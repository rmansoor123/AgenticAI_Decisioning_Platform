"""Triton config for pay-risk-v1 (plan P4 rulings 2, 9). Names and types are the skl2onnx output (zipmap off, opset 17):
input 'features' FP32 [-1, n]; outputs 'label' INT64 [-1] and 'probabilities' FP32 [-1, 2]."""
MODEL_NAME = 'pay-risk-v1'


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
