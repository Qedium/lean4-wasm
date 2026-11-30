# Distributed under the OSI-approved BSD 3-Clause License.  See accompanying
# file Copyright.txt or https://cmake.org/licensing for details.

cmake_minimum_required(VERSION 3.5)

if(EXISTS "/workspace/build-native/stage1/lean4lean/src/lean4lean-stamp/lean4lean-gitclone-lastrun.txt" AND EXISTS "/workspace/build-native/stage1/lean4lean/src/lean4lean-stamp/lean4lean-gitinfo.txt" AND
  "/workspace/build-native/stage1/lean4lean/src/lean4lean-stamp/lean4lean-gitclone-lastrun.txt" IS_NEWER_THAN "/workspace/build-native/stage1/lean4lean/src/lean4lean-stamp/lean4lean-gitinfo.txt")
  message(STATUS
    "Avoiding repeated git clone, stamp file is up to date: "
    "'/workspace/build-native/stage1/lean4lean/src/lean4lean-stamp/lean4lean-gitclone-lastrun.txt'"
  )
  return()
endif()

execute_process(
  COMMAND ${CMAKE_COMMAND} -E rm -rf "/workspace/build-native/stage1/lean4lean/src/lean4lean"
  RESULT_VARIABLE error_code
)
if(error_code)
  message(FATAL_ERROR "Failed to remove directory: '/workspace/build-native/stage1/lean4lean/src/lean4lean'")
endif()

# try the clone 3 times in case there is an odd git clone issue
set(error_code 1)
set(number_of_tries 0)
while(error_code AND number_of_tries LESS 3)
  execute_process(
    COMMAND "/usr/bin/git"
            clone --no-checkout --config "advice.detachedHead=false" "https://github.com/Kha/lean4lean" "lean4lean"
    WORKING_DIRECTORY "/workspace/build-native/stage1/lean4lean/src"
    RESULT_VARIABLE error_code
  )
  math(EXPR number_of_tries "${number_of_tries} + 1")
endwhile()
if(number_of_tries GREATER 1)
  message(STATUS "Had to git clone more than once: ${number_of_tries} times.")
endif()
if(error_code)
  message(FATAL_ERROR "Failed to clone repository: 'https://github.com/Kha/lean4lean'")
endif()

execute_process(
  COMMAND "/usr/bin/git"
          checkout "lean4-bundle-4.35" --
  WORKING_DIRECTORY "/workspace/build-native/stage1/lean4lean/src/lean4lean"
  RESULT_VARIABLE error_code
)
if(error_code)
  message(FATAL_ERROR "Failed to checkout tag: 'lean4-bundle-4.35'")
endif()

set(init_submodules TRUE)
if(init_submodules)
  execute_process(
    COMMAND "/usr/bin/git" 
            submodule update --recursive --init 
    WORKING_DIRECTORY "/workspace/build-native/stage1/lean4lean/src/lean4lean"
    RESULT_VARIABLE error_code
  )
endif()
if(error_code)
  message(FATAL_ERROR "Failed to update submodules in: '/workspace/build-native/stage1/lean4lean/src/lean4lean'")
endif()

# Complete success, update the script-last-run stamp file:
#
execute_process(
  COMMAND ${CMAKE_COMMAND} -E copy "/workspace/build-native/stage1/lean4lean/src/lean4lean-stamp/lean4lean-gitinfo.txt" "/workspace/build-native/stage1/lean4lean/src/lean4lean-stamp/lean4lean-gitclone-lastrun.txt"
  RESULT_VARIABLE error_code
)
if(error_code)
  message(FATAL_ERROR "Failed to copy script-last-run stamp file: '/workspace/build-native/stage1/lean4lean/src/lean4lean-stamp/lean4lean-gitclone-lastrun.txt'")
endif()
