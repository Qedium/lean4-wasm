file(REMOVE_RECURSE
  "CMakeFiles/lean-beam"
  "CMakeFiles/lean-beam-complete"
  "lean-beam-native/src/lean-beam-stamp/lean-beam-build"
  "lean-beam-native/src/lean-beam-stamp/lean-beam-configure"
  "lean-beam-native/src/lean-beam-stamp/lean-beam-download"
  "lean-beam-native/src/lean-beam-stamp/lean-beam-install"
  "lean-beam-native/src/lean-beam-stamp/lean-beam-mkdir"
  "lean-beam-native/src/lean-beam-stamp/lean-beam-patch"
  "lean-beam-native/src/lean-beam-stamp/lean-beam-update"
)

# Per-language clean rules from dependency scanning.
foreach(lang )
  include(CMakeFiles/lean-beam.dir/cmake_clean_${lang}.cmake OPTIONAL)
endforeach()
