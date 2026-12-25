"""Domain-neutral helpers reused from the ATO trainer WITHOUT modifying it (plan P4 rulings 2, 12): the urllib MLflow REST
client and the skl2onnx / onnxruntime helpers. This is the one place that puts the ATO folder on sys.path (appended, so a
payments module of the same name would win)."""
import os
import sys

ATO_DIR = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'ato'))
if ATO_DIR not in sys.path:
    sys.path.append(ATO_DIR)

from mlflow_rest import MlflowRest  # noqa: E402
from ato_export import export_onnx, onnx_probabilities, onnx_parity, describe  # noqa: E402

__all__ = ['MlflowRest', 'export_onnx', 'onnx_probabilities', 'onnx_parity', 'describe']
