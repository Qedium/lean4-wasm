# Distributed under the OSI-approved BSD 3-Clause License.  See accompanying
# file Copyright.txt or https://cmake.org/licensing for details.

cmake_minimum_required(VERSION 3.5)

file(MAKE_DIRECTORY
  "/workspace"
  "/workspace/build-native/stage1"
  "/workspace/build-native/stage1-prefix"
  "/workspace/build-native/stage1-prefix/tmp"
  "/workspace/build-native/stage1-prefix/src/stage1-stamp"
  "/workspace/build-native/stage1-prefix/src"
  "/workspace/build-native/stage1-prefix/src/stage1-stamp"
)

set(configSubDirs )
foreach(subDir IN LISTS configSubDirs)
    file(MAKE_DIRECTORY "/workspace/build-native/stage1-prefix/src/stage1-stamp/${subDir}")
endforeach()
if(cfgdir)
  file(MAKE_DIRECTORY "/workspace/build-native/stage1-prefix/src/stage1-stamp${cfgdir}") # cfgdir has leading slash
endif()
