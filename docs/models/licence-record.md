# Model licence record — media generation

**Status:** verified 2026-12-10 from publisher sources only (the publisher's own
Hugging Face model card / licence text or GitHub repository; third-party sources
were pointers, never evidence). Full verification working:
`LICENCE-VERIFICATION-2026-12-10.md` (engineering handover, 2026-12-10).

**The gate** (standing, ADR-019 / licence watch): a model must be usable inside a
**sold product** — served to customers, weights redistributable to our own GPU
hosts — without non-commercial terms, undisclosed conditions, or copyleft that
reaches the product. Permissiveness is never inferred: a licence that cannot be
established from an authoritative source is UNVERIFIED and fails the gate until
proven.

**Scope of this record:** the exact checkpoints the ComfyUI executor allowlists
(`packages/ai-providers/src/comfyui.ts`), one candidate, and the output-moderation
classifiers. GPU-host artifact identity for every checkpoint below is a separate
question (records-only until the authorized GPU verification session confirms
the on-host files are these checkpoints).

## Executor allowlist — all PASS (Apache-2.0 throughout)

| # | Checkpoint (exact file) | Publisher / distributor | Licence | Verdict |
|---|---|---|---|---|
| 1 | `flux1-schnell-fp8.safetensors` | Black Forest Labs; FP8 file distributed by Comfy-Org (`Comfy-Org/Flux-1-Schnell`) | Apache-2.0 (both layers) | **PASS** |
| 2 | `wan2.2_t2v_high_noise_14B_fp16.safetensors` | Wan-AI (Alibaba); ComfyUI files via Comfy-Org | Apache-2.0 | **PASS** |
| 3 | `wan2.2_t2v_low_noise_14B_fp16.safetensors` | Wan-AI (Alibaba); ComfyUI files via Comfy-Org | Apache-2.0 | **PASS** |
| 4 | `umt5_xxl_fp16.safetensors` | Google (UMT5-XXL), shipped via Wan-AI / Comfy-Org | Apache-2.0 | **PASS** |
| 5 | `wan_2.1_vae.safetensors` | Wan-AI (Wan2.1 line); shipped via Comfy-Org | Apache-2.0 | **PASS** |
| 6 | `wan2.2_t2v_lightx2v_4steps_lora_v1.1_high_noise.safetensors` | Lightx2v; ComfyUI conversion via Comfy-Org | Apache-2.0 | **PASS** |
| 7 | `wan2.2_t2v_lightx2v_4steps_lora_v1.1_low_noise.safetensors` | Lightx2v; ComfyUI conversion via Comfy-Org | Apache-2.0 | **PASS** |

Provenance and terms, per checkpoint:

1. **FLUX.1-schnell FP8** — base model `black-forest-labs/FLUX.1-schnell`; BFL's own
   card: "Released under the `apache-2.0` licence, the model can be used for
   personal, scientific, and commercial purposes."
   (https://huggingface.co/black-forest-labs/FLUX.1-schnell) The deployed file is
   Comfy-Org's repackaging, whose card declares `license: apache-2.0` with
   `base_model: black-forest-labs/FLUX.1-schnell` and adds no separate terms.
   (https://huggingface.co/Comfy-Org/Flux-1-Schnell/blob/main/README.md) The BFL
   card's "Out-of-Scope Use" list is acceptable-use text under an Apache-2.0
   grant, not a commercial restriction; no revenue threshold, no MAU cap, no
   output-ownership claim. The single-file checkpoint also carries the schnell
   text-encoder and VAE weights; the release is Apache-2.0 as a whole.
2–3. **WAN 2.2 T2V A14B experts** — `Wan-AI/Wan2.2-T2V-A14B` (released 2025-07-28);
   its License Agreement states the models "are licensed under the Apache 2.0
   License" and claims no rights over generated contents.
   (https://huggingface.co/Wan-AI/Wan2.2-T2V-A14B) The executor's split files
   live in `Comfy-Org/Wan_2.2_ComfyUI_Repackaged` (card declares Apache-2.0).
   (https://huggingface.co/Comfy-Org/Wan_2.2_ComfyUI_Repackaged/blob/main/README.md)
   **There is no revenue threshold and no custom "WAN licence"** — the sub-$10M
   community licence in older records belongs to LTX-Video 2.5, which is not in
   this executor's path (see exclusions). The card attaches conduct
   accountability (no unlawful/harmful content, no harmful dissemination of
   personal information, no misinformation, no targeting vulnerable
   populations); no territory restriction.
4. **UMT5-XXL encoder** — upstream `google/umt5-xxl` declares `license:
   apache-2.0`. (https://huggingface.co/google/umt5-xxl/blob/main/README.md)
   Every layer of the distribution chain (Wan-AI repos, Comfy-Org repackaging)
   is Apache-2.0; the encoder carries no divergent licence. Keep Google
   attribution per Apache-2.0 notices.
5. **WAN VAE** — from the Wan2.1 line; `Wan-AI/Wan2.1-T2V-14B` declares
   Apache-2.0 in card metadata and carries the Apache License 2.0 as its root
   `LICENSE.txt`, with the same no-rights-over-outputs agreement.
   (https://huggingface.co/Wan-AI/Wan2.1-T2V-14B) Distributed to the executor
   via the Comfy-Org repackaged repo (Apache-2.0, as above).
6–7. **Lightx2v LoRAs** — Wan2.2-T2V-A14B 4-step distillation LoRAs, version
   **V1.1**, rank-64 ("Seko-V1.1", released 2025-08-07), upstream in
   `lightx2v/Wan2.2-Lightning`; card metadata declares Apache-2.0 and the
   License Agreement claims no rights over generated contents.
   (https://huggingface.co/lightx2v/Wan2.2-Lightning) The executor's filenames
   are the Comfy-Org conversions (Apache-2.0 layer). Caveat, not a gate issue:
   the Lightning repo adopts evaluation prompts from Movie Gen Bench under
   CC BY-NC 4.0 — benchmark prompt text for evaluation only; not part of the
   LoRA weights and nothing in the product path ships or depends on it.

Redistribution obligations for all seven: standard Apache-2.0 — retain licence
and copyright notices, state changes if modified, no trademark grant.
Licence text: https://www.apache.org/licenses/LICENSE-2.0

## Candidate — Z-Image-Turbo: PASS on licence, NOT installed

- **Model:** `Tongyi-MAI/Z-Image-Turbo` (Tongyi-MAI, Alibaba) — distilled 8-NFE
  variant of the 6B S3-DiT image model, released 2025-11-26. Its own card
  metadata declares `license: apache-2.0`; no custom licence file or additional
  terms. (https://huggingface.co/Tongyi-MAI/Z-Image-Turbo/blob/main/README.md)
- **Status:** licence gate PASSED; installation is a separate owner decision
  (paul, 2026-12-10 §6: stays uninstalled until the FLUX path is verified and a
  clear product benefit is shown). The verdict covers the official Tongyi-MAI
  checkpoint only — a third-party re-upload needs its own check — and the
  weights file recorded on the dev GPU host is UNVERIFIED as this checkpoint.
- **Not Qwen-Image 2.1:** Z-Image-Turbo is a different model from a different
  team. The standing exclusion of Qwen-Image 2.1 (Qwen Research License,
  non-commercial) is unaffected and remains in force.

## Output moderation classifiers

None of the generation models above ships a publisher safety checker in the
ComfyUI path, so output moderation is a standalone classifier decision. A
single NSFW classifier is NOT comprehensive moderation; it is one layer
alongside the pre-submission prompt filter.

| Classifier | Licence | Verdict |
|---|---|---|
| **Falconsai/nsfw_image_detection** | Apache-2.0 | **PASS — recommended primary** |
| Marqo/nsfw-image-detection-384 | Apache-2.0 | PASS — optional second vote |
| CompVis/stable-diffusion-safety-checker | CreativeML OpenRAIL-M | CONDITIONAL — not recommended |
| NudeNet | AGPL-3.0 | **FAIL — excluded** |

- **Falconsai/nsfw_image_detection** — ViT-B/16 binary `normal`/`nsfw`
  classifier, ~86M parameters, ~343 MB, CPU-runnable. Card metadata declares
  `license: apache-2.0` (the repo carries no separate LICENSE file; the basis
  is the card metadata, recorded for transparency).
  (https://huggingface.co/Falconsai/nsfw_image_detection/blob/main/README.md)
  Known limits: binary only; training data proprietary/undisclosed, so
  thresholds must be validated on TuGPT's own output samples. Approved for
  evaluation in an isolated test environment (paul, 2026-12-10 §6).
- **Marqo/nsfw-image-detection-384** — ViT-tiny at 384px, ~6M parameters,
  trained on 220k images including AI-generated imagery. Card declares
  Apache-2.0. (https://huggingface.co/Marqo/nsfw-image-detection-384/blob/main/README.md)
- **CompVis safety checker** — OpenRAIL-M permits commercial/service use but
  obliges redistributors to pass the same use restrictions to all downstream
  users; also technically tuned to Stable Diffusion 1.x concepts, not
  FLUX/WAN output distributions. Not recommended while clean Apache-2.0
  alternatives exist.
  (https://huggingface.co/spaces/CompVis/stable-diffusion-license)
- **NudeNet — FAIL.** AGPL-3.0 (weights inherit AGPL-3.0 from the Ultralytics
  YOLOv8 base, per the upstream author). The network clause would attach
  source-offer obligations to a network-served deployment inside a sold
  product. Flagged explicitly because NudeNet is bundled in many community
  ComfyUI node packs — it must not drift into the pipeline via a node pack.
  (https://github.com/notAI-tech/NudeNet)

## Standing exclusions (unaffected by this record)

- **FLUX.1-dev** — banned (non-commercial BFL licence), excluded in code.
- **FLUX 3** — FLUX Kommunity License v1.0; outside the gate until separately
  proven. Not in the executor.
- **LTX-Video 2.5** — LTX-2.x Community License Agreement (commercial
  royalty-free below $10M revenue, but not open-source); outside the gate
  until separately proven. Not in the executor. (This is the licence whose
  revenue threshold was previously misattributed to WAN 2.2 — corrected by
  this record.)
- **Qwen-Image 2.1** — Qwen Research License Agreement, non-commercial
  (research/evaluation only); excluded from a sold product. (ADR-019's
  "Qwen-Image" means the Apache-2.0 1.x line, not 2.1.)

## Maintenance

Adding a checkpoint to the executor allowlist requires a row in this record
first: exact file, publisher, distributor, licence established from the
publisher's own source, and a gate verdict. If any publisher relicenses a
checkpoint, the record is updated and the affected lane stops until the new
terms pass the gate.
