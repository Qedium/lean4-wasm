# Distributed under the OSI-approved BSD 3-Clause License.  See accompanying
# file Copyright.txt or https://cmake.org/licensing for details.

cmake_minimum_required(VERSION 3.5)

file(MAKE_DIRECTORY
  "/workspace/build-native/stage1/con-ron/src/con-ron"
  "/workspace/build-native/stage1/con-ron/src/con-ron-build"
  "/workspace/build-native/stage1/con-ron"
  "/workspace/build-native/stage1/con-ron/tmp"
  "/workspace/build-native/stage1/con-ron/src/con-ron-stamp"
  "/workspace/build-native/stage1/con-ron/src"
  "/workspace/build-native/stage1/con-ron/src/con-ron-stamp"
)

set(configSubDirs )
foreach(subDir IN LISTS configSubDirs)
    file(MAKE_DIRECTORY "/workspace/build-native/stage1/con-ron/src/con-ron-stamp/${subDir}")
endforeach()
if(cfgdir)
  file(MAKE_DIRECTORY "/workspace/build-native/stage1/con-ron/src/con-ron-stamp${cfgdir}") # cfgdir has leading slash
endif()
