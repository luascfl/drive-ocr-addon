#!/usr/bin/env python3
"""US-004: compares Tesseract preprocessing/parameter variants on a PDF.
Usage: bench_variants.py file.pdf reference.txt [--pages 1-1] [--variants a,b,c] [--dpi 300]
Metrics: CER (character error rate), WER (word error rate), difflib agreement and mean time per page.
Does not persist extracted text. Temporary images live in --work-dir and are removed at the end."""
import argparse
import difflib
import os
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

try:
    from .accuracy import calculate_cer, calculate_wer, normalize_whitespace, tokenize
except ImportError:
    from accuracy import calculate_cer, calculate_wer, normalize_whitespace, tokenize

# name -> (ImageMagick preprocessing or None, tesseract args, uses tessdata_best)
V = {
    "base":      (None, ["--psm", "3"], None),
    "psm4":      (None, ["--psm", "4"], None),
    "psm1":      (None, ["--psm", "1"], None),
    "sauvola":   (None, ["--psm", "3", "-c", "thresholding_method=2"], None),
    "adaptotsu": (None, ["--psm", "3", "-c", "thresholding_method=1"], None),
    "deskew":    (["-deskew", "40%"], ["--psm", "3"], None),
    "normalize": (["-normalize"], ["--psm", "3"], None),
    # grayscale morphology: Erode shrinks light regions (thickens dark text); Dilate does the opposite
    "erode":     (["-morphology", "Erode", "Diamond:1"], ["--psm", "3"], None),
    "dilate":    (["-morphology", "Dilate", "Diamond:1"], ["--psm", "3"], None),
    "clean":     (["-deskew", "40%", "-normalize", "-despeckle"], ["--psm", "3"], None),
    "best":      (None, ["--psm", "3"], True),
    "best+clean": (["-deskew", "40%", "-normalize", "-despeckle"], ["--psm", "3"], True),
    "best+sauvola": (None, ["--psm", "3", "-c", "thresholding_method=2"], True),
    "best+clean+sauvola": (["-deskew", "40%", "-normalize", "-despeckle"], ["--psm", "3", "-c", "thresholding_method=2"], True),
}

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("pdf"); ap.add_argument("ref")
    ap.add_argument("--pages", default="1-12"); ap.add_argument("--dpi", type=int, default=300)
    ap.add_argument("--variants", default=",".join(V)); ap.add_argument("--langs", default="por+eng")
    ap.add_argument("--best-tessdata-dir", help="Directory with the tessdata_best models")
    ap.add_argument("--work-dir", default=None,
                    help="Parent directory for temporary files (defaults to the system temp directory)")
    a = ap.parse_args()
    try:
        p1, p2 = (int(x) for x in a.pages.split("-"))
    except ValueError:
        ap.error("--pages must use start-end format")
    if p1 < 1 or p2 < p1 or a.dpi < 1:
        ap.error("Pages and DPI must be positive, and end >= start")
    names = a.variants.split(",")
    if any(name not in V for name in names):
        ap.error("Unknown variant; options: " + ",".join(V))
    if any(V[name][2] for name in names) and not a.best_tessdata_dir:
        ap.error("Best variants require --best-tessdata-dir")
    
    ref_raw = Path(a.ref).read_text(encoding="utf-8")
    ref_norm = ref_raw.lower()
    ref_clean = normalize_whitespace(ref_norm)
    ref_t = tokenize(ref_norm)
    if not ref_t:
        ap.error("Reference text has no tokens")
        
    if a.work_dir:
        Path(a.work_dir).mkdir(parents=True, exist_ok=True)
    w = Path(tempfile.mkdtemp(prefix="bench_", dir=a.work_dir))
    env = dict(os.environ, OMP_THREAD_LIMIT="1")
    try:
        for n in range(p1, p2 + 1):
            subprocess.run(["pdftoppm", "-r", str(a.dpi), "-gray", "-f", str(n), "-l", str(n), "-singlefile", a.pdf, str(w / f"p{n:02d}")], check=True)
        print(f"{'variant':20} {'CER':>7} {'WER':>7} {'difflib':>8} {'s/page':>7}  (ref={len(ref_clean)} chars, {len(ref_clean.split())} words, load {os.getloadavg()[0]:.1f})", flush=True)
        for name in names:
            pre, targs, use_best = V[name]
            text, elapsed = [], 0.0
            for n in range(p1, p2 + 1):
                src = w / f"p{n:02d}.pgm"
                t0 = time.perf_counter()
                if pre:
                    dst = w / f"q{n:02d}.pgm"
                    subprocess.run(["convert", str(src), *pre, str(dst)], check=True)
                    src = dst
                cmd = ["tesseract", str(src), "stdout", "-l", a.langs, "--dpi", str(a.dpi), *targs]
                if use_best: cmd += ["--tessdata-dir", a.best_tessdata_dir]
                r = subprocess.run(cmd, capture_output=True, text=True, env=env, check=True)
                elapsed += time.perf_counter() - t0
                text.append(r.stdout)
                if pre: dst.unlink()
            full_hyp = "\n".join(text)
            hyp_norm = full_hyp.lower()
            cer = calculate_cer(ref_norm, hyp_norm)
            wer = calculate_wer(ref_norm, hyp_norm)
            c = difflib.SequenceMatcher(None, ref_t, tokenize(hyp_norm), autojunk=False).ratio()
            print(f"{name:20} {cer:7.4f} {wer:7.4f} {c:8.4f} {elapsed/(p2-p1+1):7.2f}", flush=True)
    finally:
        shutil.rmtree(w)

if __name__ == "__main__":
    main()
