# Distributed under the OSI-approved BSD 3-Clause License.  See accompanying
# file Copyright.txt or https://cmake.org/licensing for details.

cmake_minimum_required(VERSION 3.5)

if(EXISTS "/workspace/build-native/stage1/nanoda/src/nanoda-stamp/nanoda-gitclone-lastrun.txt" AND EXISTS "/workspace/build-native/stage1/nanoda/src/nanoda-stamp/nanoda-gitinfo.txt" AND
  "/workspace/build-native/stage1/nanoda/src/nanoda-stamp/nanoda-gitclone-lastrun.txt" IS_NEWER_THAN "/workspace/build-native/stage1/nanoda/src/nanoda-stamp/nanoda-gitinfo.txt")
  message(STATUS
    "Avoiding repeated git clone, stamp file is up to date: "
    "'/workspace/build-native/stage1/nanoda/src/nanoda-stamp/nanoda-gitclone-lastrun.txt'"
  )
  return()
endif()

execute_process(
  COMMAND ${CMAKE_COMMAND} -E rm -rf "/workspace/build-native/stage1/nanoda/src/nanoda"
  RESULT_VARIABLE error_code
)
if(error_code)
  message(FATAL_ERROR "Failed to remove directory: '/workspace/build-native/stage1/nanoda/src/nanoda'")
endif()

# try the clone 3 times in case there is an odd git clone issue
set(error_code 1)
set(number_of_tries 0)
while(error_code AND number_of_tries LESS 3)
  execute_process(
    COMMAND "/usr/bin/git"
            clone --no-checkout --config "advice.detachedHead=false" "https://github.com/ammkrn/nanoda_lib" "nanoda"
    WORKING_DIRECTORY "/workspace/build-native/stage1/nanoda/src"
    RESULT_VARIABLE error_code
  )
  math(EXPR number_of_tries "${number_of_tries} + 1")
endwhile()
if(number_of_tries GREATER 1)
  message(STATUS "Had to git clone more than once: ${number_of_tries} times.")
endif()
if(error_code)
  message(FATAL_ERROR "Failed to clone repository: 'https://github.com/ammkrn/nanoda_lib'")
endif()

execute_process(
  COMMAND "/usr/bin/git"
          checkout "4c544ed4099c8227f07d5de77ad1e69fb0740a27" --
  WORKING_DIRECTORY "/workspace/build-native/stage1/nanoda/src/nanoda"
  RESULT_VARIABLE error_code
)
if(error_code)
  message(FATAL_ERROR "Failed to checkout tag: '4c544ed4099c8227f07d5de77ad1e69fb0740a27'")
endif()

set(init_submodules TRUE)
if(init_submodules)
  execute_process(
    COMMAND "/usr/bin/git" 
            submodule update --recursive --init 
    WORKING_DIRECTORY "/workspace/build-native/stage1/nanoda/src/nanoda"
    RESULT_VARIABLE error_code
  )
endif()
if(error_code)
  message(FATAL_ERROR "Failed to update submodules in: '/workspace/build-native/stage1/nanoda/src/nanoda'")
endif()

# Complete success, update the script-last-run stamp file:
#
execute_process(
  COMMAND ${CMAKE_COMMAND} -E copy "/workspace/build-native/stage1/nanoda/src/nanoda-stamp/nanoda-gitinfo.txt" "/workspace/build-native/stage1/nanoda/src/nanoda-stamp/nanoda-gitclone-lastrun.txt"
  RESULT_VARIABLE error_code
)
if(error_code)
  message(FATAL_ERROR "Failed to copy script-last-run stamp file: '/workspace/build-native/stage1/nanoda/src/nanoda-stamp/nanoda-gitclone-lastrun.txt'")
endif()
