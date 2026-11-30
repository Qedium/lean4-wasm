# Distributed under the OSI-approved BSD 3-Clause License.  See accompanying
# file Copyright.txt or https://cmake.org/licensing for details.

cmake_minimum_required(VERSION 3.5)

file(MAKE_DIRECTORY
  "/workspace"
  "/workspace/build-native/stage3"
  "/workspace/build-native/stage3-prefix"
  "/workspace/build-native/stage3-prefix/tmp"
  "/workspace/build-native/stage3-prefix/src/stage3-stamp"
  "/workspace/build-native/stage3-prefix/src"
  "/workspace/build-native/stage3-prefix/src/stage3-stamp"
)

set(configSubDirs )
foreach(subDir IN LISTS configSubDirs)
    file(MAKE_DIRECTORY "/workspace/build-native/stage3-prefix/src/stage3-stamp/${subDir}")
endforeach()
if(cfgdir)
  file(MAKE_DIRECTORY "/workspace/build-native/stage3-prefix/src/stage3-stamp${cfgdir}") # cfgdir has leading slash
endif()
