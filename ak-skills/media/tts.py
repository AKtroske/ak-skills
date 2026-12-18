#!/usr/bin/env python3
"""Local TTS with a reference voice, plus a speech-to-text check.

Run inside the venv made by lib/voice.mjs (mlx-audio installed).

  tts.py synth --model M --ref-wav W --ref-text-file F --lines lines.json --out DIR
      lines.json is [{"id": "01", "text": "..."}]; writes DIR/<id>.wav, loading the model once.
  tts.py check --lines lines.json --dir DIR [--model M]
      prints {"<id>": "<transcript>"} for DIR/<id>.wav, loading the model once.
"""
import argparse
import json
import os
import sys
import tempfile

STT_MODEL = "mlx-community/parakeet-tdt-0.6b-v3"


def synth(args):
    from mlx_audio.tts.generate import generate_audio
    from mlx_audio.tts.utils import load_model

    lines = json.load(open(args.lines))
    ref_text = open(args.ref_text_file).read().strip()
    os.makedirs(args.out, exist_ok=True)
    model = load_model(model_path=args.model)  # once for every line
    failed = 0
    for line in lines:
        try:
            generate_audio(
                text=line["text"],
                model=model,
                ref_audio=args.ref_wav,
                ref_text=ref_text,
                lang_code="en",
                output_path=args.out,
                file_prefix=line["id"],
                audio_format="wav",
                verbose=False,
            )
            produced = os.path.join(args.out, f"{line['id']}_000.wav")
            if not os.path.exists(produced):
                raise RuntimeError("no audio written")
            os.replace(produced, os.path.join(args.out, f"{line['id']}.wav"))
        except Exception as e:  # one bad line must not lose the others
            print(f"line {line['id']} failed: {e}", file=sys.stderr)
            failed += 1
    return 1 if failed == len(lines) else 0


def check(args):
    from mlx_audio.stt.generate import generate_transcription
    from mlx_audio.stt.utils import load_model

    lines = json.load(open(args.lines))
    model = load_model(args.model)
    out = {}
    with tempfile.TemporaryDirectory() as tmp:
        for line in lines:
            wav = os.path.join(args.dir, f"{line['id']}.wav")
            if not os.path.exists(wav):
                continue
            seg = generate_transcription(model=model, audio=wav, output_path=os.path.join(tmp, line["id"]), format="txt")
            out[line["id"]] = seg.text.strip()
    print(json.dumps(out))
    return 0


def main():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("synth")
    s.add_argument("--model", required=True)
    s.add_argument("--ref-wav", required=True)
    s.add_argument("--ref-text-file", required=True)
    s.add_argument("--lines", required=True)
    s.add_argument("--out", required=True)
    c = sub.add_parser("check")
    c.add_argument("--lines", required=True)
    c.add_argument("--dir", required=True)
    c.add_argument("--model", default=STT_MODEL)
    args = p.parse_args()
    return synth(args) if args.cmd == "synth" else check(args)


if __name__ == "__main__":
    sys.exit(main())
