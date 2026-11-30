# Distributed under the OSI-approved BSD 3-Clause License.  See accompanying
# file Copyright.txt or https://cmake.org/licensing for details.

cmake_minimum_required(VERSION 3.5)

file(MAKE_DIRECTORY
  "/workspace/build-native/stage1/con-leche/src/con-leche"
  "/workspace/build-native/stage1/con-leche/src/con-leche-build"
  "/workspace/build-native/stage1/con-leche"
  "/workspace/build-native/stage1/con-leche/tmp"
  "/workspace/build-native/stage1/con-leche/src/con-leche-stamp"
  "/workspace/build-native/stage1/con-leche/src"
  "/workspace/build-native/stage1/con-leche/src/con-leche-stamp"
)

set(configSubDirs )
foreach(subDir IN LISTS configSubDirs)
    file(MAKE_DIRECTORY "/workspace/build-native/stage1/con-leche/src/con-leche-stamp/${subDir}")
endforeach()
if(cfgdir)
  file(MAKE_DIRECTORY "/workspace/build-native/stage1/con-leche/src/con-leche-stamp${cfgdir}") # cfgdir has leading slash
endif()
