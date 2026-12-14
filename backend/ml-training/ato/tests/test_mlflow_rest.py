"""Plan ATO-4 ruling 6: MLflow over REST with urllib only; an artifact failure never fails training; nothing is sent
without an explicit URI."""
import io
import json
import urllib.error

import mlflow_rest as M


class FakeOpener:
    def __init__(self, replies):
        self.replies = list(replies)
        self.calls = []

    def __call__(self, req, timeout=None):
        body = req.data.decode() if req.data else None
        self.calls.append((req.get_method(), req.full_url, body))
        status, payload = self.replies.pop(0)
        if status >= 400:
            raise urllib.error.HTTPError(req.full_url, status, 'x', {}, io.BytesIO(json.dumps(payload).encode()))
        return io.BytesIO(json.dumps(payload).encode())


def test_full_run_flow():
    op = FakeOpener([
        (404, {'error_code': 'RESOURCE_DOES_NOT_EXIST'}),
        (200, {'experiment_id': '7'}),
        (200, {'run': {'info': {'run_id': 'r1', 'artifact_uri': 'mlflow-artifacts:/ato-risk/r1/artifacts'}}}),
        (200, {}), (200, {}), (200, {})
    ])
    m = M.MlflowRest('http://localhost:5001', opener=op)
    exp = m.experiment_id('ato-risk')
    run_id, artifact_uri = m.create_run(exp, 'ato-risk-v1', {'sha256': 'abc'})
    m.log_batch(run_id, {'max_iter': 300, 'long': 'x' * 900}, {'test_auc': 0.91}, {'k': 'v'})
    assert m.upload_artifact(run_id, artifact_uri, 'model.onnx', b'\x00\x01') == 'ok'
    m.finish(run_id)
    methods = [c[0] for c in op.calls]
    assert methods == ['GET', 'POST', 'POST', 'POST', 'PUT', 'POST']
    assert op.calls[1][1].endswith('/api/2.0/mlflow/experiments/create') and json.loads(op.calls[1][2])['artifact_location'] == 'mlflow-artifacts:/ato-risk'
    batch = json.loads(op.calls[3][2])
    assert all(len(p['value']) <= 500 for p in batch['params'])
    assert op.calls[4][1].endswith('/api/2.0/mlflow-artifacts/artifacts/ato-risk/r1/artifacts/model.onnx')
    assert json.loads(op.calls[5][2])['status'] == 'FINISHED'


def test_artifact_failure_and_non_proxied_location_do_not_raise():
    op = FakeOpener([(503, {'error_code': 'X'})])
    m = M.MlflowRest('http://localhost:5001', opener=op)
    assert m.upload_artifact('r1', 'mlflow-artifacts:/ato-risk/r1/artifacts', 'meta.json', b'{}') == 'failed:http_503'
    assert m.upload_artifact('r1', '/mlflow/artifacts/1/r1/artifacts', 'meta.json', b'{}') == 'skipped:not_proxied'


def test_rejects_non_http_uri():
    import pytest
    with pytest.raises(ValueError):
        M.MlflowRest('file:///tmp/x')
