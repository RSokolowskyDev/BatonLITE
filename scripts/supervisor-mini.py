"""JSON-lines worker for a local, predownloaded three-label NLI ARM64 INT8 ONNX model."""
import json
from pathlib import Path
import sys

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

root = Path(sys.argv[1])
tokenizer = Tokenizer.from_file(str(root / 'tokenizer.json'))
tokenizer.enable_truncation(max_length=512, strategy='only_first')
config = json.loads((root / 'config.json').read_text())
pad_id = config['pad_token_id']
tokenizer.enable_padding(pad_id=pad_id, pad_token=tokenizer.id_to_token(pad_id))
labels = config['id2label']
if set(labels.values()) != {'entailment', 'contradiction', 'neutral'}:
    raise ValueError('Expected contradiction, entailment, and neutral labels')
opts = ort.SessionOptions()
opts.intra_op_num_threads = 2
session = ort.InferenceSession(str(root / 'onnx/model_qint8_arm64.onnx'), opts, providers=['CPUExecutionProvider'])
for line in sys.stdin:
    try:
        batch = json.loads(line)
        if not 1 <= len(batch) <= 4:
            raise ValueError('Expected one to four pairs')
        enc = tokenizer.encode_batch([(p['premise'], p['hypothesis']) for p in batch])
        tensors = {'input_ids': [e.ids for e in enc], 'attention_mask': [e.attention_mask for e in enc], 'token_type_ids': [e.type_ids for e in enc]}
        feed = {i.name: np.asarray(tensors[i.name], dtype=np.int64) for i in session.get_inputs()}
        logits = session.run(None, feed)[0]
        probs = np.exp(logits - logits.max(axis=1, keepdims=True))
        probs /= probs.sum(axis=1, keepdims=True)
        print(json.dumps([{'label': labels[str(row.argmax())], 'confidence': float(row.max())} for row in probs]), flush=True)
    except Exception as exc:
        print(json.dumps({'error': str(exc)}), flush=True)
