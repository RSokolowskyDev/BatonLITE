"""Offline evaluation adapters for locally downloaded verification models."""
import json
from pathlib import Path
import sys

import numpy as np
from tokenizers import Tokenizer

root, mode = Path(sys.argv[1]), sys.argv[2]
tokenizer = Tokenizer.from_file(str(root / 'tokenizer.json'))

def softmax(scores):
    exp = np.exp(scores - scores.max(axis=-1, keepdims=True))
    return exp / exp.sum(axis=-1, keepdims=True)

def tensors(enc, dtype=np.int64):
    return {k: np.asarray([getattr(e, attr) for e in enc], dtype=dtype) for k, attr in
            [('input_ids', 'ids'), ('attention_mask', 'attention_mask'), ('token_type_ids', 'type_ids')]}

if mode == 'hhem':
    import onnxruntime as ort
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 2
    model = ort.InferenceSession(str(root / 'model.onnx'), opts, providers=['CPUExecutionProvider'])
    tokenizer.enable_padding(pad_id=tokenizer.token_to_id('<pad>'), pad_token='<pad>')
    def support(pairs):
        # Keep the hypothesis intact when a long premise would crowd it out.
        prompts = []
        for premise, claim in pairs:
            p = tokenizer.encode(premise, add_special_tokens=False).ids[:360]
            premise = tokenizer.decode(p, skip_special_tokens=False)
            prompts.append(f'<pad> Determine if the hypothesis is true given the premise?\n\nPremise: {premise}\n\nHypothesis: {claim}')
        enc = tensors(tokenizer.encode_batch(prompts))
        return softmax(model.run(None, {i.name: enc[i.name] for i in model.get_inputs()})[0][:, 0, :])[:, 1]
elif mode == 'coreml':
    import coremltools as ct
    model = ct.models.MLModel(str(root / 'MiniCheckRoBERTa.mlpackage'), compute_units=ct.ComputeUnit.CPU_AND_NE)
    def support(pairs):
        scores = []
        for premise, claim in pairs:
            claim_ids = tokenizer.encode(' ' + claim, add_special_tokens=False).ids
            premise_ids = tokenizer.encode(premise, add_special_tokens=False).ids[:512 - 3 - len(claim_ids)]
            ids = [tokenizer.token_to_id('<s>'), *premise_ids, tokenizer.token_to_id('</s>'), *claim_ids, tokenizer.token_to_id('</s>')]
            mask = [1] * len(ids) + [0] * (512 - len(ids))
            ids += [tokenizer.token_to_id('<pad>')] * (512 - len(ids))
            output = model.predict({'input_ids': np.asarray([ids], dtype=np.int32), 'attention_mask': np.asarray([mask], dtype=np.int32)})
            scores.append(float(np.asarray(output['support_prob']).item()))
        return scores
elif mode == 'fever':
    import torch
    from transformers import AutoModelForSequenceClassification
    torch.set_num_threads(2)
    model = AutoModelForSequenceClassification.from_pretrained(str(root), local_files_only=True, use_safetensors=True).eval().float()
    tokenizer.enable_truncation(max_length=512, strategy='only_first')
    pad_id = model.config.pad_token_id
    tokenizer.enable_padding(pad_id=pad_id, pad_token=tokenizer.id_to_token(pad_id))
    def score(batch):
        enc = tensors(tokenizer.encode_batch([(p['premise'], p['hypothesis']) for p in batch]))
        with torch.inference_mode():
            logits = model(**{k: torch.from_numpy(v) for k, v in enc.items()}).logits
            probs = logits.softmax(-1).numpy()
        return [{'label': model.config.id2label[row.argmax().item()], 'confidence': float(row.max())} for row in probs]
else:
    raise ValueError(f'Unknown verifier {mode}')

if mode != 'fever':
    def score(batch):
        # Lack of support is not contradiction. Ask for positive support in both directions.
        pairs = [(p['premise'], claim) for p in batch for claim in (p['hypothesis'], p.get('opposite') or f"It is not true that {p['hypothesis'][:1].lower()}{p['hypothesis'][1:]}" )]
        results = support(pairs)
        out = []
        for yes, no in zip(results[::2], results[1::2]):
            yes, no = float(yes), float(no)
            label = 'entailment' if yes >= .8 and no < .5 else 'contradiction' if no >= .8 and yes < .5 else 'neutral'
            out.append({'label': label, 'confidence': yes if label == 'entailment' else no if label == 'contradiction' else 1, 'support': yes, 'oppositeSupport': no})
        return out

for line in sys.stdin:
    try:
        batch = json.loads(line)
        if not 1 <= len(batch) <= 4:
            raise ValueError('Expected one to four evidence pairs')
        print(json.dumps(score(batch)), flush=True)
    except Exception as exc:
        print(json.dumps({'error': str(exc)}), flush=True)
