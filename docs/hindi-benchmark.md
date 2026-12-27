# Hindi extraction benchmark

On 26 December 2026, Gemini 3.1 Flash-Lite processed six synthetic single-page
images using the workbench's `pages-v6` schema. The labels were written before
inference. Only the image and extraction instructions went to the model.
Two prescriptions, two discharge summaries and a hospital bill contain Hindi.
One English prescription checks false detection. The synthetic handwriting
uses the Kalam font at several angles. These pages contain no real patient data.

| Check | Observed |
|---|---:|
| Hindi presence or absence | 6/6 |
| Page classification | 6/6 |
| Exact Hindi transcription after normalization | 5/5 |
| Character edits / reference code points | 0/326 |
| Selected English keywords present | 12/12 |
| Structured dates and billed total | 5/5 |
| Hindi pages marked handwritten | 4/5 |

The first prescription was transcribed correctly but lacked the handwriting
flag. Regardless of that flag, the UI shows Hindi text when present.
Character error rate uses Levenshtein distance after NFC normalization and
whitespace collapse. Digits, punctuation and vowel signs are preserved.
Keywords measure limited coverage. They cannot verify translation fidelity
or the absence of hallucinations. The structured checks cover four dates
and a ₹3,500 total, including conversion from Devanagari numerals.

## Reproduction

From the repository root, install the backend and evaluation requirements
in a virtual environment and install Chrome. The frontend dependencies
include the test font. The live command uses the configured Gemini key and
can incur charges. Use synthetic fixtures only.

```sh
.venv/bin/python -m pip install -r backend/requirements.txt -r evaluations/requirements.txt
(cd frontend && npm ci && node tests/hindi-samples.mjs)
PYTHONPATH=backend .venv/bin/python -m evaluations.hindi --live
.venv/bin/python -m evaluations.hindi
```

The first run stores individual responses under ignored `data/hindi/`.
Subsequent runs reuse them. Archive the directory and regenerate the images
to run a fresh comparison. The scorer checks image digests and rejects mixed
model or schema versions. The fixture definitions are in
[the case manifest](../evaluations/hindi_cases.json).

## Limits

This small development set does not establish accuracy on natural handwriting,
phone glare, overwritten amounts, ambiguous drug names or multiple writers.
Before a pilot, obtain separately labelled, appropriately authorized examples
across writers, have a Hindi reader validate the translations and report
uncertain readings separately. Use only an approved India-resident inference
environment for real claims.
