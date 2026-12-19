import pay_export
import pay_shared


def test_reuses_the_ato_helpers_unchanged():
    assert pay_shared.MlflowRest.__module__ == 'mlflow_rest'
    assert pay_shared.export_onnx.__module__ == 'ato_export'
    assert callable(pay_shared.onnx_probabilities) and callable(pay_shared.onnx_parity) and callable(pay_shared.describe)


def test_config_names_the_payments_model_not_ato():
    cfg = pay_export.config_pbtxt(19)
    assert pay_export.MODEL_NAME == 'pay-risk-v1'
    assert cfg.startswith('name: "pay-risk-v1"\n') and 'ato-risk' not in cfg
    assert 'dims: [ -1, 19 ]' in cfg and 'name: "probabilities"' in cfg and 'platform: "onnxruntime_onnx"' in cfg
