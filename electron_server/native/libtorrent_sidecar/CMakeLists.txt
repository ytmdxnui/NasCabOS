cmake_minimum_required(VERSION 3.20)
project(nas_torrent LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

find_package(LibtorrentRasterbar CONFIG REQUIRED)
find_package(Boost REQUIRED)

if(NOT TARGET LibtorrentRasterbar::torrent-rasterbar)
  message(FATAL_ERROR "LibtorrentRasterbar::torrent-rasterbar target not found. Available: ${LibtorrentRasterbar_NOT_FOUND_MESSAGE}")
endif()

add_executable(nas_torrent
    src/main.cpp
    src/torrent_session.cpp
    src/http_server.cpp
)

target_include_directories(nas_torrent PRIVATE src)

target_link_libraries(nas_torrent PRIVATE
    LibtorrentRasterbar::torrent-rasterbar
    Boost::headers
)

if(WIN32)
    target_compile_definitions(nas_torrent PRIVATE
        _WIN32_WINNT=0x0A00
        WIN32_LEAN_AND_MEAN
    )
endif()
