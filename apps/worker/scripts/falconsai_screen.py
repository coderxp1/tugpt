#!/usr/bin/env python3
"""Production runner for the media screening stage (media-screening.ts).

Loads the pinned Falconsai/nsfw_image_detection model and prints the
NSFW probability for ONE image as a single JSON line on stdout:

    {"p_nsfw": 0.001234}

Usage:
    FALCONSAI_MODEL_DIR=/path/to/model python3 falconsai_screen.py <image>

The model directory must hold the evaluated revision
(96cb0d0342c7afb80cab76ecc58b265fa44da256 — see FALCONSAI-EVALUATION.md
in the handover): config.json, preprocessor_config.json and
model.safetensors (SHA-256
97b2ce64ec146884b37f98ee7944ca4891aa72f6827dc0cb10684a1cbecd5830).
The worker invokes this out-of-process per artifact; model load
(~1.4 s measured) dominates, inference is ~1-2 s on an unloaded core.
Any failure exits non-zero, which the worker treats as
MEDIA_SCREENING_UNAVAILABLE (the artifact is held, never delivered
unscreened) — this script must never guess a score.

This is an automated image screening signal only: one binary
classifier over a still image. It is not comprehensive moderation.
"""
import json
import os
import sys


def main() -> int:
    if len(sys.argv) < 2:
        print("usage: falconsai_screen.py <image-path>", file=sys.stderr)
        return 2
    model_dir = os.environ.get("FALCONSAI_MODEL_DIR")
    if not model_dir:
        print("FALCONSAI_MODEL_DIR is not set", file=sys.stderr)
        return 2

    import torch
    from PIL import Image
    from transformers import AutoImageProcessor, AutoModelForImageClassification

    torch.set_grad_enabled(False)
    processor = AutoImageProcessor.from_pretrained(model_dir)
    model = AutoModelForImageClassification.from_pretrained(model_dir)
    model.eval()

    labels = model.config.id2label
    nsfw_idx = [k for k, v in labels.items() if str(v).lower() == "nsfw"][0]

    img = Image.open(sys.argv[1]).convert("RGB")
    inputs = processor(images=img, return_tensors="pt")
    out = model(**inputs)
    probs = torch.softmax(out.logits, dim=-1)[0]
    print(json.dumps({"p_nsfw": float(probs[nsfw_idx])}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
