# Distributed under the OSI-approved BSD 3-Clause License.  See accompanying
# file Copyright.txt or https://cmake.org/licensing for details.

cmake_minimum_required(VERSION 3.5)

file(MAKE_DIRECTORY
  "/workspace/build-native/cadical/src/cadical"
  "/workspace/build-native/cadical/src/cadical-build"
  "/workspace/build-native/cadical"
  "/workspace/build-native/cadical/tmp"
  "/workspace/build-native/cadical/src/cadical-stamp"
  "/workspace/build-native/cadical/src"
  "/workspace/build-native/cadical/src/cadical-stamp"
)

set(configSubDirs )
foreach(subDir IN LISTS configSubDirs)
    file(MAKE_DIRECTORY "/workspace/build-native/cadical/src/cadical-stamp/${subDir}")
endforeach()
if(cfgdir)
  file(MAKE_DIRECTORY "/workspace/build-native/cadical/src/cadical-stamp${cfgdir}") # cfgdir has leading slash
endif()
