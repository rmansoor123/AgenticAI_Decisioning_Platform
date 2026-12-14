"""ONNX export of ato-risk-v1 for Triton (plan ATO-4 rulings 7, 9). Names and types are the skl2onnx output measured in
Task 0: input 'features' FP32 [None, n]; outputs 'label' INT64 [None] and 'probabilities' FP32 [None, 2]."""
import numpy as np
import onnx
import onnxruntime as ort
from skl2onnx import to_onnx
from skl2onnx.common.data_types import FloatTensorType

MODEL_NAME = 'ato-risk-v1'
_TYPES = {1: 'FLOAT', 7: 'INT64'}


def export_onnx(model, n_features):
    onx = to_onnx(model, initial_types=[('features', FloatTensorType([None, n_features]))], target_opset=17, options={id(model): {'zipmap': False}})
    return onx.SerializeToString()


def onnx_probabilities(onnx_bytes, X):
    sess = ort.InferenceSession(onnx_bytes, providers=['CPUExecutionProvider'])
    return sess.run(['probabilities'], {'features': np.asarray(X, dtype=np.float32)})[0][:, 1]


def onnx_parity(model, onnx_bytes, X):
    return float(np.max(np.abs(onnx_probabilities(onnx_bytes, X) - model.predict_proba(X)[:, 1])))


def describe(onnx_bytes):
    m = onnx.load_from_string(onnx_bytes)
    def io(v):
        t = v.type.tensor_type
        return (v.name, _TYPES.get(t.elem_type, str(t.elem_type)), [d.dim_value or None for d in t.shape.dim])
    return {'inputs': [io(i) for i in m.graph.input], 'outputs': [io(o) for o in m.graph.output]}


def config_pbtxt(n_features):
    return '\n'.join([
        'name: "%s"' % MODEL_NAME,
        'platform: "onnxruntime_onnx"',
        'max_batch_size: 0',
        'input [', '  {', '    name: "features"', '    data_type: TYPE_FP32', '    dims: [ -1, %d ]' % n_features, '  }', ']',
        'output [', '  {', '    name: "label"', '    data_type: TYPE_INT64', '    dims: [ -1 ]', '  },',
        '  {', '    name: "probabilities"', '    data_type: TYPE_FP32', '    dims: [ -1, 2 ]', '  }', ']',
        'instance_group [', '  {', '    count: 1', '    kind: KIND_CPU', '  }', ']', ''
    ])
