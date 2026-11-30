# Distributed under the OSI-approved BSD 3-Clause License.  See accompanying
# file Copyright.txt or https://cmake.org/licensing for details.

cmake_minimum_required(VERSION 3.5)

file(MAKE_DIRECTORY
  "/workspace/build-native/stage1/lean-beam-native/src/lean-beam"
  "/workspace/build-native/stage1/lean-beam-native/src/lean-beam-build"
  "/workspace/build-native/stage1/lean-beam-native"
  "/workspace/build-native/stage1/lean-beam-native/tmp"
  "/workspace/build-native/stage1/lean-beam-native/src/lean-beam-stamp"
  "/workspace/build-native/stage1/lean-beam-native/src"
  "/workspace/build-native/stage1/lean-beam-native/src/lean-beam-stamp"
)

set(configSubDirs )
foreach(subDir IN LISTS configSubDirs)
    file(MAKE_DIRECTORY "/workspace/build-native/stage1/lean-beam-native/src/lean-beam-stamp/${subDir}")
endforeach()
if(cfgdir)
  file(MAKE_DIRECTORY "/workspace/build-native/stage1/lean-beam-native/src/lean-beam-stamp${cfgdir}") # cfgdir has leading slash
endif()
