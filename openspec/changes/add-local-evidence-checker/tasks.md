## 1. Model
- [ ] 1.1 Export FactCG-DeBERTa-v3-Large to ONNX (or load with PyTorch CPU) and record resident memory and latency with a local main model loaded.
- [ ] 1.2 Replace MiniLM in the supervisor worker behind the same judge interface.

## 2. Contract
- [ ] 2.1 Return supported or unsupported with a probability per (evidence, claim) pair.
- [ ] 2.2 Fall back to the deterministic citation check if the checker is unavailable.

## 3. Validation
- [ ] 3.1 Score the saved Nemotron Super VL and Ultra answers against their tool outputs; compare with Bespoke-MiniCheck-7B on the same pairs.
- [ ] 3.2 Confirm memory headroom with the local main model at a 32K context.
