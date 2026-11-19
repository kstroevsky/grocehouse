from pathlib import Path
from PIL import Image, ImageOps, ImageEnhance, ImageFilter
import cv2
import numpy as np

src = Path('work/ocr-benchmark/edeka.jpg')
out = Path('work/ocr-benchmark/variants')
out.mkdir(parents=True, exist_ok=True)

im = Image.open(src)
upright = ImageOps.exif_transpose(im).convert('RGB')
upright.save(out / 'upright.jpg', quality=95)

# The physical receipt occupies the central strip in the correctly oriented image.
crop = upright.crop((150, 260, 1990, 3650))
crop.save(out / 'crop.jpg', quality=95)

gray = ImageOps.grayscale(crop)
gray = ImageOps.autocontrast(gray, cutoff=1)
gray = ImageEnhance.Contrast(gray).enhance(1.35)
gray.save(out / 'gray.png')

arr = np.array(gray)
clahe = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8)).apply(arr)
cv2.imwrite(str(out / 'clahe.png'), clahe)

adaptive = cv2.adaptiveThreshold(
    clahe, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C, cv2.THRESH_BINARY, 41, 13
)
cv2.imwrite(str(out / 'adaptive.png'), adaptive)

# Mild denoise + Otsu keeps thin thermal-printer strokes better than a very aggressive threshold.
denoised = cv2.fastNlMeansDenoising(clahe, None, 7, 7, 21)
_, otsu = cv2.threshold(denoised, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
cv2.imwrite(str(out / 'otsu.png'), otsu)

print('upright', upright.size, 'crop', crop.size)
for p in sorted(out.iterdir()):
    print(p.name, p.stat().st_size)
