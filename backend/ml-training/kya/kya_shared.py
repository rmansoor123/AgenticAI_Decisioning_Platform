"""What the KYA trainer takes from the ATO trainer without changing it (plan K3 Task 6): the MLflow REST client and the ONNX
helpers. The one place that puts the ATO folder on sys.path; appended, so a KYA module of the same name wins. Also Triton's config
of kya-risk-v1: names and types are what skl2onnx writes (zipmap off, opset 17)."""
import os
import sys

ATO_DIR = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'ato'))
if ATO_DIR not in sys.path:
    sys.path.append(ATO_DIR)

from mlflow_rest import MlflowRest  # noqa: E402
from ato_export import export_onnx, onnx_probabilities, onnx_parity, describe  # noqa: E402

__all__ = ['MlflowRest', 'export_onnx', 'onnx_probabilities', 'onnx_parity', 'describe', 'MODEL_NAME', 'config_pbtxt']
MODEL_NAME = 'kya-risk-v1'


def config_pbtxt(n_features):
    return '\n'.join([
        'name: "%s"' % MODEL_NAME, 'platform: "onnxruntime_onnx"', 'max_batch_size: 0',
        'input [', '  {', '    name: "features"', '    data_type: TYPE_FP32', '    dims: [ -1, %d ]' % n_features, '  }', ']',
        'output [', '  {', '    name: "label"', '    data_type: TYPE_INT64', '    dims: [ -1 ]', '  },',
        '  {', '    name: "probabilities"', '    data_type: TYPE_FP32', '    dims: [ -1, 2 ]', '  }', ']',
        'instance_group [', '  {', '    count: 1', '    kind: KIND_CPU', '  }', ']', ''
    ])
