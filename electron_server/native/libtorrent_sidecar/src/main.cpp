#include "torrent_session.hpp"
#include "http_server.hpp"

#include <chrono>
#include <csignal>
#include <filesystem>
#include <iostream>
#include <string>
#include <thread>

namespace fs = std::filesystem;
namespace nascab {

static std::atomic<bool> g_stop{false};

static void on_signal(int) { g_stop.store(true); }

static void print_usage() {
    std::cerr << "usage: nas_torrent.exe --port <http-port> --peer-port <bt-port> "
                 "--save-dir <path> [--state-dir <path>] [--bind 127.0.0.1] "
                 "[--aria2-root <path>]\n";
}

int run(int argc, char* argv[]) {
    int http_port = 0;
    int peer_port = 51413;
    std::string save_dir;
    std::string state_dir;
    std::string bind = "127.0.0.1";
    std::string aria2_root;
    int download_limit = 0;
    int upload_limit = 0;
    int connections_limit = 600;

    for (int i = 1; i < argc; ++i) {
        std::string a = argv[i];
        if (a == "--port" && i + 1 < argc) http_port = std::stoi(argv[++i]);
        else if (a == "--peer-port" && i + 1 < argc) peer_port = std::stoi(argv[++i]);
        else if (a == "--save-dir" && i + 1 < argc) save_dir = argv[++i];
        else if (a == "--state-dir" && i + 1 < argc) state_dir = argv[++i];
        else if (a == "--bind" && i + 1 < argc) bind = argv[++i];
        else if (a == "--aria2-root" && i + 1 < argc) aria2_root = argv[++i];
        else if (a == "--download-limit" && i + 1 < argc) download_limit = std::stoi(argv[++i]);
        else if (a == "--upload-limit" && i + 1 < argc) upload_limit = std::stoi(argv[++i]);
        else if (a == "--connections-limit" && i + 1 < argc) connections_limit = std::stoi(argv[++i]);
        else if (a == "--help") { print_usage(); return 0; }
    }
    if (http_port <= 0 || save_dir.empty()) {
        print_usage();
        return 2;
    }

    std::signal(SIGINT, on_signal);
    std::signal(SIGTERM, on_signal);

    TorrentSession session(save_dir, peer_port, state_dir);
    SessionSettings initial;
    initial.download_rate_limit = download_limit > 0 ? download_limit : 0;
    initial.upload_rate_limit = upload_limit > 0 ? upload_limit : 0;
    initial.connections_limit = connections_limit > 0 ? connections_limit : 200;
    session.apply_settings(initial);
    session.start();

    HttpServer server(session, bind, http_port, aria2_root);
    server.run();
    std::cout << "[libtorrent-sidecar] http listening on " << bind << ":" << http_port
              << " peer port " << peer_port << " save-dir " << save_dir << "\n";

    while (!g_stop.load()) {
        std::this_thread::sleep_for(std::chrono::milliseconds(250));
    }
    std::cout << "[libtorrent-sidecar] shutting down\n";
    server.stop();
    session.stop();
    return 0;
}

} // namespace nascab

int main(int argc, char* argv[]) {
    try {
        return nascab::run(argc, argv);
    } catch (const std::exception& e) {
        std::cerr << "[libtorrent-sidecar] fatal: " << e.what() << "\n";
        return 1;
    }
}
