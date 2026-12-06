# Perch 2 (trimmed) licence notice

`features.tflite` is derived from Google's Perch 2 model (`google/bird-vocalization-classifier`,
variation `perch_v2_cpu`, version 1, from Kaggle Models), converted to TFLite with only its
spatial-feature output and float16 weights. `prototypes.npz` holds Perch 2's prototype
weights for this project's 15 target species, with per-prototype weights fitted by this
project.

Perch 2 is licensed under the Apache License, Version 2.0. You may obtain a copy of the
License at http://www.apache.org/licenses/LICENSE-2.0. Unless required by applicable law
or agreed to in writing, software distributed under the License is distributed on an "AS
IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.

Modifications: output restricted to the spatial embedding (the 14,795-species scoring
layer removed), weights converted to float16, and prototypes for 15 species extracted.
