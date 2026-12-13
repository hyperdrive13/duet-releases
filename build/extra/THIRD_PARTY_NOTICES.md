# Third-party notices: Duet Matrix

Duet Matrix ships these components. Their full license texts are in this folder (resources) and in
resources\polystrata.

## PolyStrata (local inference engine), MIT License
Copyright (c) 2026 Niko1221 and the Strata contributors
Copyright (c) 2026 VecSzn and the PolyStrata contributors
Source: https://github.com/simplexai-labs/PolyStrata (bundled build: commit 7cef9524a6e938cc12a62da17e0380333938b05d, v0.2.20-poly.11)
License: resources\polystrata\LICENSE-PolyStrata.txt. Upstream Strata (Niko1221/Strata) is MIT too and is not bundled.

## Python 3.12.10 (embeddable package), PSF License
https://www.python.org. License: resources\polystrata\terminal\python\LICENSE.txt

## Python packages used by PolyStrata's server
numpy, jinja2, markupsafe, regex, pyyaml, tqdm, requests, urllib3, idna, charset-normalizer, certifi, truststore,
pillow, psutil, colorama. Each package's license is in its *.dist-info folder under
resources\polystrata\terminal\python\Lib\site-packages.

## NVIDIA CUDA runtime libraries (cudart64_13.dll, cublas64_13.dll, cublasLt64_13.dll, nvblas64_13.dll)
Redistributed under the NVIDIA CUDA Toolkit End User License Agreement, Attachment A (CUDA Runtime, CUDA BLAS
Library, NVIDIA "Drop-in" BLAS Library; version-numbered file names are covered).
https://docs.nvidia.com/cuda/eula/index.html. License: resources\polystrata\cuda\*License.txt

## Electron and Chromium
Electron (MIT) and Chromium's licenses: LICENSE.electron.txt and LICENSES.chromium.html next to Duet Matrix.exe.

No model weights are included. Models are downloaded or chosen by you after installing.
