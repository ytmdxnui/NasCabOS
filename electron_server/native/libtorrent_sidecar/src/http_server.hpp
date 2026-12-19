#pragma once

#include "torrent_session.hpp"

#include <boost/asio.hpp>
#include <atomic>
#include <memory>
#include <string>
#include <thread>

namespace nascab {

class HttpServer {
public:
    HttpServer(TorrentSession& session, std::string bind_host, int port,
               std::string aria2_root = "");
    ~HttpServer();

    void run();
    void stop();

private:
    void accept_loop();
    void handle_connection(boost::asio::ip::tcp::socket& socket);

    TorrentSession& session_;
    std::string bind_host_;
    int port_;
    std::string aria2_root_;
    std::atomic<bool> running_{false};
    std::unique_ptr<boost::asio::io_context> ioc_;
    std::unique_ptr<boost::asio::ip::tcp::acceptor> acceptor_;
    std::thread accept_thread_;
};

} // namespace nascab
