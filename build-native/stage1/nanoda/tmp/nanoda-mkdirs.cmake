# Distributed under the OSI-approved BSD 3-Clause License.  See accompanying
# file Copyright.txt or https://cmake.org/licensing for details.

cmake_minimum_required(VERSION 3.5)

file(MAKE_DIRECTORY
  "/workspace/build-native/stage1/nanoda/src/nanoda"
  "/workspace/build-native/stage1/nanoda/src/nanoda-build"
  "/workspace/build-native/stage1/nanoda"
  "/workspace/build-native/stage1/nanoda/tmp"
  "/workspace/build-native/stage1/nanoda/src/nanoda-stamp"
  "/workspace/build-native/stage1/nanoda/src"
  "/workspace/build-native/stage1/nanoda/src/nanoda-stamp"
)

set(configSubDirs )
foreach(subDir IN LISTS configSubDirs)
    file(MAKE_DIRECTORY "/workspace/build-native/stage1/nanoda/src/nanoda-stamp/${subDir}")
endforeach()
if(cfgdir)
  file(MAKE_DIRECTORY "/workspace/build-native/stage1/nanoda/src/nanoda-stamp${cfgdir}") # cfgdir has leading slash
endif()
