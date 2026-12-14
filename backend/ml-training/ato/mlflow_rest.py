"""Minimal MLflow tracking client over the REST API (urllib only; no mlflow package; plan ATO-4 ruling 6). Never logs a
secret: params are the training hyper-parameters and split descriptions; tags carry hashes and codes."""
import json
import time
import urllib.error
import urllib.parse
import urllib.request

PROXY_PREFIX = 'mlflow-artifacts:/'


class MlflowRest:
    def __init__(self, base_uri, opener=None, timeout=10):
        u = urllib.parse.urlparse(base_uri or '')
        if u.scheme not in ('http', 'https') or not u.netloc:
            raise ValueError('MLflow URI must be http(s)')
        self.base = base_uri.rstrip('/')
        self.opener = opener or urllib.request.urlopen
        self.timeout = timeout

    def _call(self, method, path, body=None, raw=None, content_type='application/json'):
        data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
        req = urllib.request.Request(self.base + path, data=data, method=method, headers={'Content-Type': content_type})
        with self.opener(req, timeout=self.timeout) as resp:
            text = resp.read().decode() or '{}'
        return json.loads(text)

    def experiment_id(self, name):
        try:
            got = self._call('GET', '/api/2.0/mlflow/experiments/get-by-name?' + urllib.parse.urlencode({'experiment_name': name}))
            return got['experiment']['experiment_id']
        except urllib.error.HTTPError as e:
            if e.code != 404:
                raise
        return self._call('POST', '/api/2.0/mlflow/experiments/create', {'name': name, 'artifact_location': PROXY_PREFIX + name})['experiment_id']

    def create_run(self, experiment_id, run_name, tags):
        got = self._call('POST', '/api/2.0/mlflow/runs/create', {'experiment_id': experiment_id, 'run_name': run_name, 'start_time': int(time.time() * 1000), 'tags': [{'key': k, 'value': str(v)[:5000]} for k, v in tags.items()]})
        info = got['run']['info']
        return info['run_id'], info.get('artifact_uri', '')

    def log_batch(self, run_id, params, metrics, tags):
        now = int(time.time() * 1000)
        self._call('POST', '/api/2.0/mlflow/runs/log-batch', {
            'run_id': run_id,
            'params': [{'key': k, 'value': str(v)[:500]} for k, v in params.items()],
            'metrics': [{'key': k, 'value': float(v), 'timestamp': now, 'step': 0} for k, v in metrics.items()],
            'tags': [{'key': k, 'value': str(v)[:5000]} for k, v in tags.items()]
        })

    def upload_artifact(self, run_id, artifact_uri, rel_path, data):
        if not artifact_uri.startswith(PROXY_PREFIX):
            return 'skipped:not_proxied'
        path = artifact_uri[len(PROXY_PREFIX):].lstrip('/') + '/' + rel_path
        try:
            self._call('PUT', '/api/2.0/mlflow-artifacts/artifacts/' + urllib.parse.quote(path), raw=data, content_type='application/octet-stream')
            return 'ok'
        except urllib.error.HTTPError as e:
            return 'failed:http_%d' % e.code
        except (urllib.error.URLError, OSError) as e:
            return 'failed:%s' % type(e).__name__.lower()

    def finish(self, run_id, status='FINISHED'):
        self._call('POST', '/api/2.0/mlflow/runs/update', {'run_id': run_id, 'status': status, 'end_time': int(time.time() * 1000)})
