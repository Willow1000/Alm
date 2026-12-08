"""Local speech-to-text worker for Cluely.

Speaks a tiny protocol over stdin/stdout so no network port is opened:
  request : one JSON line {"id": n, "bytes": N, "language": "en" | null},
            followed by N bytes of 16 kHz mono signed 16-bit PCM
  reply   : one JSON line {"id": n, "text": "..."} or {"id": n, "error": "..."}
A {"ready": true} line is sent once the model has loaded.
"""
import json
import os
import sys

import numpy as np
from faster_whisper import WhisperModel

out = sys.stdout
stdin = sys.stdin.buffer


def send(message):
    out.write(json.dumps(message) + "\n")
    out.flush()


def main():
    size = sys.argv[1] if len(sys.argv) > 1 else "small"
    # More threads than this made it slower in testing, and it leaves the
    # rest of the machine responsive during a call.
    threads = max(1, min(4, (os.cpu_count() or 4) // 2))
    try:
        model = WhisperModel(size, device="cpu", compute_type="int8", cpu_threads=threads)
    except Exception as err:  # model missing and no network, bad name, ...
        send({"ready": False, "error": str(err)})
        return
    send({"ready": True, "model": size})

    while True:
        line = stdin.readline()
        if not line:
            return
        request = json.loads(line)
        pcm = stdin.read(request["bytes"])
        try:
            audio = np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768
            segments, _ = model.transcribe(
                audio,
                language=request.get("language") or None,
                beam_size=1,
                vad_filter=True,
                condition_on_previous_text=False,
            )
            # Whisper invents stock phrases on noise; those segments score as
            # probably-not-speech, so they are left out.
            text = " ".join(
                s.text.strip()
                for s in segments
                if s.no_speech_prob < 0.6 and s.avg_logprob > -1.0
            )
            send({"id": request["id"], "text": text.strip()})
        except Exception as err:
            send({"id": request["id"], "error": str(err)})


if __name__ == "__main__":
    main()
