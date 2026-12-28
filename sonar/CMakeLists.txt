# Sonar in a CMake project, for the SDK's download (the libraries aren't in the source):
#   add_subdirectory(sonar-sdk-0.2.1)
#   target_link_libraries(your_program sonar)
# Sonar becomes part of your program: nothing to ship beside it.
cmake_minimum_required(VERSION 3.15)

if(NOT CMAKE_SIZEOF_VOID_P EQUAL 8)
  message(FATAL_ERROR "The Sonar SDK is for 64-bit programs")
endif()

if(WIN32)
  if(NOT MSVC)
    message(FATAL_ERROR "The Sonar SDK's CMake file is for Visual C++ on Windows. With another compiler, link with windows-x64/sonar.dll")
  endif()
  set(SONAR_LIBRARY "${CMAKE_CURRENT_LIST_DIR}/windows-x64/sonar-static.lib")
  set(SONAR_NEEDS ntdll)
else()
  set(SONAR_LIBRARY "${CMAKE_CURRENT_LIST_DIR}/linux-x64/libsonar.a")
  set(SONAR_NEEDS gcc_s rt pthread m dl)
endif()
if(NOT EXISTS "${SONAR_LIBRARY}")
  message(FATAL_ERROR "${SONAR_LIBRARY} isn't there: it comes in the Sonar SDK's download, not in its source")
endif()

add_library(sonar STATIC IMPORTED GLOBAL)
set_target_properties(sonar PROPERTIES
  IMPORTED_LOCATION "${SONAR_LIBRARY}"
  INTERFACE_INCLUDE_DIRECTORIES "${CMAKE_CURRENT_LIST_DIR}/include"
  INTERFACE_LINK_LIBRARIES "${SONAR_NEEDS}")
