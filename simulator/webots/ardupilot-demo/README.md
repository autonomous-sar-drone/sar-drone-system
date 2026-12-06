# ArduPilot demonstration patch

The final simulated flights used ArduPilot at upstream commit `1511f27194f1dcc3728270883047bdf022b3fd53` with local changes to four upstream files: `libraries/SITL/SIM_Webots_Python.cpp`, `SIM_Webots_Python.h`, and the two Webots Python controller files. This patch records those changes: simulated timestamp handling and SAR camera publishing integration. It is not a guarantee of simulator stability.

The patch to ArduPilot is distributed under the upstream GNU GPL version 3 (see [COPYING.txt](COPYING.txt)); upstream copyright and license notices remain in the original files. Obtain the matching upstream source at <https://github.com/ArduPilot/ardupilot/tree/1511f27194f1dcc3728270883047bdf022b3fd53>. The separately supplied project camera publisher is covered by the repository MIT license. The example flight parameter files are supplied for simulation use with this upstream setup; retain applicable upstream licensing for ArduPilot-derived configuration. No upstream binary or third-party mesh is redistributed here.

See [Webots setup](../README.md) for applying this patch to a separate clean checkout. Do not also apply the original camera-only installer to these same controller files.
