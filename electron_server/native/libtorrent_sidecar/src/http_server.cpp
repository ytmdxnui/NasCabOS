#include "http_server.hpp"

#include <boost/asio/ip/address.hpp>
#include <boost/asio/ip/tcp.hpp>
#include <boost/beast/core.hpp>
#include <boost/beast/http.hpp>
#include <boost/beast/version.hpp>

#include <algorithm>
#include <cctype>
#include <chrono>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <functional>
#include <iostream>
#include <regex>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

namespace beast = boost::beast;
namespace http = beast::http;
namespace net = boost::asio;
using tcp = net::ip::tcp;
namespace fs = std::filesystem;
namespace nascab {

// 按文件扩展名给出正确的 Content-Type：边下边播流地址没有扩展名，
// 浏览器 <video> 依赖 MIME 判断容器格式；统一 application/octet-stream 会导致
// Web 端播放器直接报错无法起播。
static std::string content_type_for_path(const std::string& disk_path) {
    std::string ext;
    try {
        ext = fs::u8path(disk_path).extension().u8string();
    } catch (...) {
        ext.clear();
    }
    if (!ext.empty() && ext[0] == '.') ext.erase(0, 1);
    for (char& c : ext) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    if (ext == "mp4" || ext == "m4v") return "video/mp4";
    if (ext == "webm") return "video/webm";
    if (ext == "mkv") return "video/x-matroska";
    if (ext == "mov") return "video/quicktime";
    if (ext == "avi") return "video/x-msvideo";
    if (ext == "ts" || ext == "m2ts" || ext == "mts") return "video/mp2t";
    if (ext == "flv") return "video/x-flv";
    if (ext == "wmv") return "video/x-ms-wmv";
    if (ext == "rm" || ext == "rmvb") return "application/vnd.rn-realmedia-vbr";
    if (ext == "mp3") return "audio/mpeg";
    if (ext == "m4a" || ext == "aac") return "audio/mp4";
    if (ext == "flac") return "audio/flac";
    if (ext == "wav") return "audio/wav";
    if (ext == "ogg" || ext == "oga") return "audio/ogg";
    if (ext == "opus") return "audio/opus";
    if (ext == "jpg" || ext == "jpeg") return "image/jpeg";
    if (ext == "png") return "image/png";
    if (ext == "gif") return "image/gif";
    if (ext == "webp") return "image/webp";
    if (ext == "srt" || ext == "vtt" || ext == "ass" || ext == "ssa")
        return "text/plain; charset=utf-8";
    return "application/octet-stream";
}

static std::string json_escape(const std::string& s) {
    std::string out;
    out.reserve(s.size());
    for (char c : s) {
        switch (c) {
            case '\"': out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\n': out += "\\n"; break;
            case '\r': out += "\\r"; break;
            case '\t': out += "\\t"; break;
            default:
                if (static_cast<unsigned char>(c) < 0x20) {
                    char buf[8];
                    std::snprintf(buf, sizeof(buf), "\\u%04x", c);
                    out += buf;
                } else {
                    out += c;
                }
        }
    }
    return out;
}

static std::string url_decode(std::string s) {
    std::string out;
    for (size_t i = 0; i < s.size(); ++i) {
        if (s[i] == '%' && i + 2 < s.size()) {
            int v = 0;
            if (std::isxdigit(s[i + 1]) && std::isxdigit(s[i + 2])) {
                std::istringstream iss(s.substr(i + 1, 2));
                iss >> std::hex >> v;
                out.push_back(static_cast<char>(v));
                i += 2;
                continue;
            }
        }
        out.push_back(s[i] == '+' ? ' ' : s[i]);
    }
    return out;
}

// Extract a JSON string field, with minimal escaping awareness.
static std::string json_get_string(const std::string& body, const std::string& key) {
    std::string needle = "\"" + key + "\"";
    size_t p = body.find(needle);
    if (p == std::string::npos) return "";
    p = body.find(':', p + needle.size());
    if (p == std::string::npos) return "";
    p = body.find('"', p + 1);
    if (p == std::string::npos) return "";
    size_t end = p + 1;
    while (end < body.size()) {
        if (body[end] == '\\') { end += 2; continue; }
        if (body[end] == '"') break;
        ++end;
    }
    std::string raw = body.substr(p + 1, end - p - 1);
    std::string out;
    for (size_t i = 0; i < raw.size(); ++i) {
        if (raw[i] == '\\' && i + 1 < raw.size()) {
            ++i;
            switch (raw[i]) {
                case 'n': out += '\n'; break;
                case 'r': out += '\r'; break;
                case 't': out += '\t'; break;
                case '"': out += '"'; break;
                case '\\': out += '\\'; break;
                case 'u': {
                    if (i + 4 < raw.size()) {
                        int cp = std::stoi(raw.substr(i + 1, 4), nullptr, 16);
                        out += static_cast<char>(cp & 0xFF);
                        i += 4;
                    }
                    break;
                }
                default: out += raw[i]; break;
            }
        } else {
            out += raw[i];
        }
    }
    return out;
}

static std::vector<int> json_get_int_array(const std::string& body, const std::string& key) {
    std::vector<int> out;
    std::string needle = "\"" + key + "\"";
    size_t p = body.find(needle);
    if (p == std::string::npos) return out;
    p = body.find('[', p + needle.size());
    if (p == std::string::npos) return out;
    size_t end = body.find(']', p + 1);
    if (end == std::string::npos) return out;
    std::string arr = body.substr(p + 1, end - p - 1);
    std::istringstream iss(arr);
    std::string tok;
    while (std::getline(iss, tok, ',')) {
        try { out.push_back(std::stoi(tok)); } catch (...) {}
    }
    return out;
}

static int json_get_int(const std::string& body, const std::string& key, int def = 0) {
    std::string needle = "\"" + key + "\"";
    size_t p = body.find(needle);
    if (p == std::string::npos) return def;
    p = body.find(':', p + needle.size());
    if (p == std::string::npos) return def;
    size_t end = p + 1;
    while (end < body.size() && (body[end] == ' ' || body[end] == '\t')) ++end;
    size_t start = end;
    if (end < body.size() && body[end] == '-') ++end;
    while (end < body.size() && std::isdigit(static_cast<unsigned char>(body[end]))) ++end;
    if (end == start) return def;
    try { return std::stoi(body.substr(start, end - start)); } catch (...) { return def; }
}

static bool json_has_key(const std::string& body, const std::string& key) {
    return body.find("\"" + key + "\"") != std::string::npos;
}

static bool json_get_bool(const std::string& body, const std::string& key, bool def = false) {
    std::string needle = "\"" + key + "\"";
    size_t p = body.find(needle);
    if (p == std::string::npos) return def;
    p = body.find(':', p + needle.size());
    if (p == std::string::npos) return def;
    // 只读冒号后紧邻的那个值。以前是 body.substr(p+1) 之后整段 find("true")，
    // 于是 {"base64":false,"sequential":true} 会把 base64 读成 true（磁力被当成
    // base64 解码 → invalid_torrent），顺序下载/自动开始一开就必然失败。
    size_t v = p + 1;
    while (v < body.size() && (body[v] == ' ' || body[v] == '\t' || body[v] == '\r' || body[v] == '\n')) ++v;
    if (body.compare(v, 4, "true") == 0) return true;
    if (body.compare(v, 5, "false") == 0) return false;
    return def;
}

HttpServer::HttpServer(TorrentSession& session, std::string bind_host, int port,
                       std::string aria2_root)
    : session_(session), bind_host_(std::move(bind_host)), port_(port),
      aria2_root_(std::move(aria2_root)) {}

HttpServer::~HttpServer() { stop(); }

void HttpServer::run() {
    if (running_.exchange(true)) return;
    ioc_ = std::make_unique<net::io_context>();
    tcp::endpoint ep(net::ip::make_address(bind_host_), static_cast<unsigned short>(port_));
    acceptor_ = std::make_unique<tcp::acceptor>(*ioc_, ep);
    accept_thread_ = std::thread([this] { accept_loop(); });
}

void HttpServer::stop() {
    if (!running_.exchange(false)) return;
    if (acceptor_) { boost::system::error_code ec; acceptor_->close(ec); }
    if (ioc_) ioc_->stop();
    if (accept_thread_.joinable()) accept_thread_.join();
}

void HttpServer::accept_loop() {
    while (running_.load()) {
        boost::system::error_code ec;
        tcp::socket socket(*ioc_);
        acceptor_->accept(socket, ec);
        if (ec) {
            if (!running_.load()) break;
            std::this_thread::sleep_for(std::chrono::milliseconds(50));
            continue;
        }
        std::thread([this, s = std::move(socket)]() mutable {
            try { handle_connection(s); } catch (const std::exception& e) {
                std::cerr << "[libtorrent-sidecar] connection error: " << e.what() << "\n";
            }
        }).detach();
    }
}

static void send_json(beast::tcp_stream& stream, http::response<http::string_body>& res,
                      int status, const std::string& body) {
    res.result(status);
    res.set(http::field::content_type, "application/json; charset=utf-8");
    res.set(http::field::access_control_allow_origin, "*");
    res.body() = body;
    res.prepare_payload();
    beast::error_code ec;
    http::write(stream, res, ec);
}

static std::string torrent_items_json(const std::vector<TorrentItem>& items) {
    std::ostringstream oss;
    oss << "[";
    for (size_t i = 0; i < items.size(); ++i) {
        if (i) oss << ",";
        const auto& t = items[i];
        oss << "{\"infohash\":\"" << json_escape(t.infohash)
            << "\",\"name\":\"" << json_escape(t.name)
            << "\",\"total_size\":" << t.total_size
            << ",\"wanted_size\":" << t.wanted_size
            << ",\"progress\":" << t.progress
            << ",\"download_rate\":" << t.download_rate
            << ",\"upload_rate\":" << t.upload_rate
            << ",\"num_peers\":" << t.num_peers
            << ",\"num_seeds\":" << t.num_seeds
            << ",\"num_connections\":" << t.num_connections
            << ",\"paused\":" << (t.paused ? "true" : "false")
            << ",\"finished\":" << (t.finished ? "true" : "false")
            << ",\"has_metadata\":" << (t.has_metadata ? "true" : "false")
            << ",\"seeding\":" << (t.seeding ? "true" : "false")
            << ",\"awaiting_files\":" << (t.awaiting_files ? "true" : "false")
            << ",\"sequential\":" << (t.sequential ? "true" : "false")
            << ",\"state\":\"" << json_escape(t.state)
            << "\",\"save_path\":\"" << json_escape(t.save_path)
            << "\",\"downloaded\":" << t.downloaded
            << ",\"uploaded\":" << t.uploaded
            << ",\"ratio\":" << t.ratio
            << ",\"eta\":" << t.eta
            << ",\"active_time\":" << t.active_time
            << ",\"added_time\":" << t.added_time
            << ",\"error\":\"" << json_escape(t.error) << "\"}";
    }
    oss << "]";
    return oss.str();
}

static std::string files_json(const std::vector<FileItem>& files) {
    std::ostringstream oss;
    oss << "[";
    for (size_t i = 0; i < files.size(); ++i) {
        if (i) oss << ",";
        const auto& f = files[i];
        oss << "{\"index\":" << f.index
            << ",\"path\":\"" << json_escape(f.path)
            << "\",\"size\":" << f.size
            << ",\"offset\":" << f.offset
            << ",\"priority\":" << f.priority
            << ",\"downloaded\":" << f.downloaded << "}";
    }
    oss << "]";
    return oss.str();
}

static std::string trackers_json(const std::vector<TrackerItem>& items) {
    std::ostringstream oss;
    oss << "[";
    for (size_t i = 0; i < items.size(); ++i) {
        if (i) oss << ",";
        const auto& t = items[i];
        oss << "{\"url\":\"" << json_escape(t.url)
            << "\",\"verified\":" << (t.verified ? "true" : "false")
            << ",\"fails\":" << t.fails
            << ",\"updating\":" << (t.updating ? "true" : "false")
            << ",\"message\":\"" << json_escape(t.message)
            << "\",\"seeds\":" << t.seeds
            << ",\"leechers\":" << t.leechers << "}";
    }
    oss << "]";
    return oss.str();
}

static std::string peers_json(const std::vector<PeerItem>& items) {
    std::ostringstream oss;
    oss << "[";
    for (size_t i = 0; i < items.size(); ++i) {
        if (i) oss << ",";
        const auto& p = items[i];
        oss << "{\"ip\":\"" << json_escape(p.ip)
            << "\",\"client\":\"" << json_escape(p.client)
            << "\",\"download_rate\":" << p.download_rate
            << ",\"upload_rate\":" << p.upload_rate
            << ",\"progress\":" << p.progress
            << ",\"seed\":" << (p.seed ? "true" : "false")
            << ",\"incoming\":" << (p.incoming ? "true" : "false")
            << ",\"utp\":" << (p.utp ? "true" : "false") << "}";
    }
    oss << "]";
    return oss.str();
}

static std::string settings_json(const SessionSettings& st, const std::string& save_dir) {
    std::ostringstream oss;
    oss << "{\"download_rate_limit\":" << st.download_rate_limit
        << ",\"upload_rate_limit\":" << st.upload_rate_limit
        << ",\"connections_limit\":" << st.connections_limit
        << ",\"max_peers_per_torrent\":" << st.max_peers_per_torrent
        << ",\"max_uploads_per_torrent\":" << st.max_uploads_per_torrent
        << ",\"active_downloads\":" << st.active_downloads
        << ",\"active_seeds\":" << st.active_seeds
        << ",\"active_limit\":" << st.active_limit
        << ",\"enable_dht\":" << (st.enable_dht ? "true" : "false")
        << ",\"enable_lsd\":" << (st.enable_lsd ? "true" : "false")
        << ",\"enable_upnp\":" << (st.enable_upnp ? "true" : "false")
        << ",\"enable_natpmp\":" << (st.enable_natpmp ? "true" : "false")
        << ",\"encryption\":" << st.encryption
        << ",\"auto_start\":" << (st.auto_start ? "true" : "false")
        << ",\"sequential_default\":" << (st.sequential_default ? "true" : "false")
        << ",\"save_dir\":\"" << json_escape(save_dir) << "\"}";
    return oss.str();
}

void HttpServer::handle_connection(tcp::socket& socket) {
    beast::tcp_stream stream(std::move(socket));
    beast::flat_buffer buffer;
    http::request<http::string_body> req;
    beast::error_code ec;
    http::read(stream, buffer, req, ec);
    if (ec) return;

    const std::string target(req.target().data(), req.target().size());
    const std::string method(req.method_string().data(), req.method_string().size());
    const std::string body = req.body();

    // ---- Streaming endpoint: GET /api/stream/<hash>/<index> ----
    if (method == "GET" && target.rfind("/api/stream/", 0) == 0) {
        std::string rest = target.substr(std::string("/api/stream/").size());
        auto qpos = rest.find('?');
        std::string pathpart = qpos == std::string::npos ? rest : rest.substr(0, qpos);
        size_t slash = pathpart.find('/');
        if (slash == std::string::npos) {
            http::response<http::string_body> res{http::status::bad_request, req.version()};
            send_json(stream, res, 400, "{\"error\":\"bad_stream_path\"}");
            return;
        }
        std::string hash = url_decode(pathpart.substr(0, slash));
        int file_index = -1;
        try { file_index = std::stoi(pathpart.substr(slash + 1)); } catch (...) {}

        {
            auto st = session_.status(hash);
            if (!st) {
                http::response<http::string_body> res{http::status::not_found, req.version()};
                send_json(stream, res, 404, "{\"error\":\"torrent_not_found\"}");
                return;
            }
            if (!st->has_metadata) {
                http::response<http::string_body> res{http::status::conflict, req.version()};
                send_json(stream, res, 409, "{\"error\":\"metadata_pending\"}");
                return;
            }
            // 播放器开始拉流 = 用户明确要播放：不再因为任务处于 paused 直接 409。
            // 自动把任务拉起、把目标文件提到播放优先并预取首段，避免
            // "点了播放但任务没启动/首包太慢"导致播放器直接报错。
            session_.prepare_playback(hash, file_index, 0);
        }
        auto rf = session_.resolve_file(hash, file_index);
        if (!rf) {
            http::response<http::string_body> res{http::status::not_found, req.version()};
            send_json(stream, res, 404, "{\"error\":\"file_not_found\"}");
            return;
        }

        std::int64_t range_start = 0;
        std::int64_t range_end = rf->file_size - 1;
        bool has_range = false;
        if (auto it = req.find(http::field::range); it != req.end()) {
            std::string rv(it->value().data(), it->value().size());
            std::smatch m;
            if (std::regex_search(rv, m, std::regex("bytes=(\\d+)-(\\d*)"))) {
                has_range = true;
                range_start = std::stoll(m[1].str());
                if (m[2].matched && !m[2].str().empty())
                    range_end = std::stoll(m[2].str());
            }
        }
        if (range_start < 0) range_start = 0;
        if (range_end >= rf->file_size) range_end = rf->file_size - 1;
        if (range_end < range_start) {
            http::response<http::string_body> res{http::status::range_not_satisfiable, req.version()};
            res.set(http::field::content_range, "bytes */" + std::to_string(rf->file_size));
            res.set(http::field::access_control_allow_origin, "*");
            res.prepare_payload();
            beast::error_code e2;
            http::write(stream, res, e2);
            return;
        }
        std::int64_t chunk = range_end - range_start + 1;

        // Drive the streaming priority window so libtorrent pulls the bytes the
        // player needs next from the fastest peers.
        session_.update_stream_window(hash, file_index, range_start);

        // Backpressure: wait only for the piece containing the requested start
        // byte. Serving a whole open-ended range (players often ask "bytes=0-")
        // would otherwise stall until the entire file is downloaded.
        constexpr std::int64_t kMaxChunk = 4LL * 1024 * 1024;
        std::int64_t wait_len = std::min<std::int64_t>(chunk, 4LL * 1024 * 1024);
        // 播放器的读超时通常只有 8 秒左右：等不到首包时如果一直挂住，播放器
        // 会直接判定播放失败（用户看到的"播放出错"）。这里最多等 6 秒，
        // 未就绪就返回 503 + Retry-After，播放器会按可重试错误自动重试，
        // 而不是把整次播放判死。
        const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(6);
        while (session_.available_bytes_from(hash, file_index, range_start, wait_len) <= 0) {
            if (std::chrono::steady_clock::now() > deadline) {
                http::response<http::string_body> res{http::status::service_unavailable, req.version()};
                res.set(http::field::retry_after, "1");
                send_json(stream, res, 503, "{\"error\":\"range_not_ready\"}");
                return;
            }
            session_.update_stream_window(hash, file_index, range_start);
            std::this_thread::sleep_for(std::chrono::milliseconds(100));
        }
        std::int64_t available = session_.available_bytes_from(hash, file_index, range_start, kMaxChunk);
        if (available <= 0) available = std::min<std::int64_t>(chunk, kMaxChunk);

        // libtorrent returns UTF-8 paths; std::ifstream(const char*) would
        // interpret them as the ANSI code page (CP936 on zh-CN Windows) and
        // fail to open any path with non-ASCII characters. Route through
        // fs::u8path so the native wide path is built correctly.
        std::ifstream in(fs::u8path(rf->disk_path), std::ios::binary);
        if (!in.is_open()) {
            http::response<http::string_body> res{http::status::internal_server_error, req.version()};
            send_json(stream, res, 500, "{\"error\":\"open_failed\"}");
            return;
        }
        in.seekg(range_start, std::ios::beg);
        std::int64_t to_read = std::min<std::int64_t>(chunk, std::min<std::int64_t>(available, kMaxChunk));
        std::vector<char> data(static_cast<size_t>(to_read));
        in.read(data.data(), static_cast<std::streamsize>(to_read));
        std::streamsize got = in.gcount();
        if (got <= 0) {
            http::response<http::string_body> res{http::status::internal_server_error, req.version()};
            send_json(stream, res, 500, "{\"error\":\"read_failed\"}");
            return;
        }

        http::response<http::string_body> res{http::status::ok, req.version()};
        res.set(http::field::content_type, content_type_for_path(rf->disk_path));
        res.set(http::field::accept_ranges, "bytes");
        res.set(http::field::access_control_allow_origin, "*");
        res.set(http::field::content_range,
                "bytes " + std::to_string(range_start) + "-" +
                    std::to_string(range_start + got - 1) + "/" +
                    std::to_string(rf->file_size));
        // 始终按 206 返回实际下发的分段：一次最多 4MB，若对无 Range 的请求回 200
        // 会让播放器以为文件只有这几 MB 而截断/无法拖动。
        res.result(http::status::partial_content);
        res.body().assign(data.data(), static_cast<size_t>(got));
        res.prepare_payload();
        beast::error_code e3;
        http::write(stream, res, e3);
        return;
    }

    // ---- aria2 补源静态文件服务: GET /api/aria2file/<infohash>/<relpath...> ----
    // 供 libtorrent 作为 BEP-19 URL seed 拉取 aria2 已整文件下载完成的文件。
    // v1 门控：只有该文件「整文件完成」（磁盘实际大小 == 种子声明大小且被标记完成）
    // 才返回数据，否则 404——避免把稀疏/未完成文件里的 0 字节喂给 libtorrent 造成
    // piece 反复校验失败。
    if (method == "GET" && target.rfind("/api/aria2file/", 0) == 0) {
        std::string rest = target.substr(std::string("/api/aria2file/").size());
        auto qpos = rest.find('?');
        std::string pathpart = qpos == std::string::npos ? rest : rest.substr(0, qpos);
        size_t slash = pathpart.find('/');
        if (slash == std::string::npos) {
            http::response<http::string_body> res{http::status::bad_request, req.version()};
            send_json(stream, res, 400, "{\"error\":\"bad_aria2file_path\"}");
            return;
        }
        std::string hash = url_decode(pathpart.substr(0, slash));
        std::string rel_raw = pathpart.substr(slash + 1);
        std::string rel_path = url_decode(rel_raw);
        // 路径穿越防护。
        if (rel_path.empty() || rel_path.find("..") != std::string::npos) {
            http::response<http::string_body> res{http::status::bad_request, req.version()};
            send_json(stream, res, 400, "{\"error\":\"bad_path\"}");
            return;
        }
        auto af = session_.resolve_aria2_file(hash, rel_path, aria2_root_);
        if (!af) {
            http::response<http::string_body> res{http::status::not_found, req.version()};
            send_json(stream, res, 404, "{\"error\":\"aria2_file_not_found\"}");
            return;
        }
        int fidx = session_.file_index_by_relative_path(hash, rel_path);
        bool marked_complete = fidx >= 0 && session_.is_aria2_file_complete(hash, fidx);
        std::error_code fec;
        auto st_size = fs::file_size(fs::u8path(af->disk_path), fec);
        // 门控：未标记完成 / 文件不存在 / 实际大小不足 → 404（让 libtorrent 稍后重试）。
        if (!marked_complete || fec || static_cast<std::int64_t>(st_size) != af->declared_size ||
            af->declared_size <= 0) {
            http::response<http::string_body> res{http::status::not_found, req.version()};
            send_json(stream, res, 404, "{\"error\":\"aria2_file_not_ready\"}");
            return;
        }

        std::int64_t file_size = af->declared_size;
        std::int64_t range_start = 0;
        std::int64_t range_end = file_size - 1;
        if (auto it = req.find(http::field::range); it != req.end()) {
            std::string rv(it->value().data(), it->value().size());
            std::smatch m;
            if (std::regex_search(rv, m, std::regex("bytes=(\\d+)-(\\d*)"))) {
                range_start = std::stoll(m[1].str());
                if (m[2].matched && !m[2].str().empty())
                    range_end = std::stoll(m[2].str());
            }
        }
        if (range_start < 0) range_start = 0;
        if (range_end >= file_size) range_end = file_size - 1;
        if (range_end < range_start) {
            http::response<http::string_body> res{http::status::range_not_satisfiable, req.version()};
            res.set(http::field::content_range, "bytes */" + std::to_string(file_size));
            res.set(http::field::access_control_allow_origin, "*");
            res.prepare_payload();
            beast::error_code e2;
            http::write(stream, res, e2);
            return;
        }
        std::int64_t want = range_end - range_start + 1;
        constexpr std::int64_t kA2MaxChunk = 8LL * 1024 * 1024;
        std::int64_t to_read = std::min<std::int64_t>(want, kA2MaxChunk);

        std::ifstream in(fs::u8path(af->disk_path), std::ios::binary);
        if (!in.is_open()) {
            http::response<http::string_body> res{http::status::internal_server_error, req.version()};
            send_json(stream, res, 500, "{\"error\":\"open_failed\"}");
            return;
        }
        in.seekg(range_start, std::ios::beg);
        std::vector<char> data(static_cast<size_t>(to_read));
        in.read(data.data(), static_cast<std::streamsize>(to_read));
        std::streamsize got = in.gcount();
        if (got <= 0) {
            http::response<http::string_body> res{http::status::internal_server_error, req.version()};
            send_json(stream, res, 500, "{\"error\":\"read_failed\"}");
            return;
        }
        http::response<http::string_body> res{http::status::partial_content, req.version()};
        res.set(http::field::content_type, content_type_for_path(af->disk_path));
        res.set(http::field::accept_ranges, "bytes");
        res.set(http::field::access_control_allow_origin, "*");
        res.set(http::field::content_range,
                "bytes " + std::to_string(range_start) + "-" +
                    std::to_string(range_start + got - 1) + "/" + std::to_string(file_size));
        res.body().assign(data.data(), static_cast<size_t>(got));
        res.prepare_payload();
        beast::error_code e3;
        http::write(stream, res, e3);
        return;
    }

    // ---- Control API ----
    http::response<http::string_body> res{http::status::ok, req.version()};

    auto hash_from_query = [&]() -> std::string {
        size_t q = target.find("hash=");
        if (q == std::string::npos) return "";
        std::string h = target.substr(q + 5);
        auto amp = h.find('&');
        if (amp != std::string::npos) h = h.substr(0, amp);
        return url_decode(h);
    };

    if (method == "GET" && target == "/api/ping") {
        send_json(stream, res, 200, "{\"ok\":true,\"service\":\"libtorrent-sidecar\"}");
    } else if (method == "GET" && target == "/api/stats") {
        SessionStats s = session_.stats();
        std::ostringstream oss;
        oss << "{\"ok\":true,\"stats\":{\"dht_nodes\":" << s.dht_nodes
            << ",\"download_rate\":" << s.download_rate
            << ",\"upload_rate\":" << s.upload_rate
            << ",\"total_download\":" << s.total_download
            << ",\"total_upload\":" << s.total_upload
            << ",\"num_torrents\":" << s.num_torrents
            << ",\"num_peers\":" << s.num_peers
            << ",\"incoming_connections\":" << s.incoming_connections
            << ",\"listen_port\":" << s.listen_port
            << ",\"listen_ok\":" << (s.listen_ok ? "true" : "false")
            << ",\"portmap_ok\":" << (s.portmap_ok ? "true" : "false")
            << ",\"port_status\":\"" << json_escape(s.port_status)
            << "\",\"nat_type\":\"" << json_escape(s.nat_type) << "\"}}";
        send_json(stream, res, 200, oss.str());
    } else if (method == "POST" && target == "/api/pause_all") {
        session_.pause_all();
        send_json(stream, res, 200, "{\"ok\":true}");
    } else if (method == "POST" && target == "/api/resume_all") {
        session_.resume_all();
        send_json(stream, res, 200, "{\"ok\":true}");
    } else if (method == "POST" && target == "/api/add") {
        std::string source = json_get_string(body, "source");
        bool is_b64 = json_get_bool(body, "base64", false);
        bool paused = json_get_bool(body, "paused", false);
        bool sequential = json_get_bool(body, "sequential", false);
        bool metadata_only = json_get_bool(body, "metadata_only", false);
        std::string save_path = json_get_string(body, "save_path");
        auto select = json_get_int_array(body, "select_files");
        AddResult r = session_.add(source, is_b64, select, paused, save_path, sequential, metadata_only);
        std::ostringstream oss;
        oss << "{\"ok\":" << (r.ok ? "true" : "false")
            << ",\"infohash\":\"" << json_escape(r.infohash)
            << "\",\"name\":\"" << json_escape(r.name)
            << "\",\"error\":\"" << json_escape(r.error)
            << "\",\"files\":" << files_json(r.files) << "}";
        send_json(stream, res, r.ok ? 200 : 400, oss.str());
    } else if (method == "GET" && target == "/api/list") {
        send_json(stream, res, 200, "{\"ok\":true,\"torrents\":" +
                                        torrent_items_json(session_.list()) + "}");
    } else if (method == "GET" && target.rfind("/api/status", 0) == 0) {
        std::string hash = hash_from_query();
        auto st = session_.status(hash);
        if (!st) {
            send_json(stream, res, 404, "{\"error\":\"not_found\"}");
        } else {
            std::vector<TorrentItem> one{*st};
            send_json(stream, res, 200, "{\"ok\":true,\"torrent\":" +
                                            torrent_items_json(one) + "}");
        }
    } else if (method == "GET" && target.rfind("/api/files", 0) == 0) {
        std::string hash = hash_from_query();
        send_json(stream, res, 200, "{\"ok\":true,\"files\":" +
                                        files_json(session_.files(hash)) + "}");
    } else if (method == "GET" && target.rfind("/api/trackers", 0) == 0) {
        std::string hash = hash_from_query();
        send_json(stream, res, 200, "{\"ok\":true,\"trackers\":" +
                                        trackers_json(session_.trackers(hash)) + "}");
    } else if (method == "POST" && target == "/api/trackers") {
        std::string hash = json_get_string(body, "hash");
        std::string action = json_get_string(body, "action");
        std::string url = json_get_string(body, "url");
        bool ok = false;
        if (action == "add") ok = session_.add_tracker(hash, url);
        else if (action == "remove") ok = session_.remove_tracker(hash, url);
        else if (action == "reannounce") ok = session_.reannounce(hash);
        send_json(stream, res, ok ? 200 : 400,
                  std::string("{\"ok\":") + (ok ? "true" : "false") + "}");
    } else if (method == "GET" && target.rfind("/api/peers", 0) == 0) {
        std::string hash = hash_from_query();
        send_json(stream, res, 200, "{\"ok\":true,\"peers\":" +
                                        peers_json(session_.peers(hash)) + "}");
    } else if (method == "POST" && target == "/api/pause") {
        std::string hash = json_get_string(body, "hash");
        send_json(stream, res, 200, "{\"ok\":" +
                                        std::string(session_.pause(hash) ? "true" : "false") + "}");
    } else if (method == "POST" && target == "/api/resume") {
        std::string hash = json_get_string(body, "hash");
        send_json(stream, res, 200, "{\"ok\":" +
                                        std::string(session_.resume(hash) ? "true" : "false") + "}");
    } else if (method == "POST" && target == "/api/prepare_playback") {
        std::string hash = json_get_string(body, "hash");
        int file_index = json_get_int(body, "file_index", 0);
        std::int64_t offset = static_cast<std::int64_t>(json_get_int(body, "offset", 0));
        bool ok = session_.prepare_playback(hash, file_index, offset);
        send_json(stream, res, ok ? 200 : 404,
                  std::string("{\"ok\":") + (ok ? "true" : "false") + "}");
    } else if (method == "POST" && target == "/api/priorities") {
        std::string hash = json_get_string(body, "hash");
        auto files = json_get_int_array(body, "files");
        bool ok = session_.set_file_priorities(hash, files);
        send_json(stream, res, ok ? 200 : 404,
                  std::string("{\"ok\":") + (ok ? "true" : "false") + "}");
    } else if (method == "POST" && target == "/api/file_priorities") {
        std::string hash = json_get_string(body, "hash");
        auto priorities = json_get_int_array(body, "priorities");
        bool ok = session_.set_file_priorities_full(hash, priorities);
        send_json(stream, res, ok ? 200 : 404,
                  std::string("{\"ok\":") + (ok ? "true" : "false") + "}");
    } else if (method == "POST" && target == "/api/sequential") {
        std::string hash = json_get_string(body, "hash");
        bool seq = json_get_bool(body, "sequential", false);
        bool ok = session_.set_sequential(hash, seq);
        send_json(stream, res, ok ? 200 : 404,
                  std::string("{\"ok\":") + (ok ? "true" : "false") + "}");
    } else if (method == "GET" && target.rfind("/api/settings", 0) == 0) {
        SessionSettings st = session_.settings();
        send_json(stream, res, 200, "{\"ok\":true,\"settings\":" +
                                        settings_json(st, session_.default_save_path()) + "}");
    } else if (method == "POST" && target == "/api/settings") {
        SessionSettings st = session_.settings();
        if (json_has_key(body, "download_rate_limit"))
            st.download_rate_limit = json_get_int(body, "download_rate_limit", st.download_rate_limit);
        if (json_has_key(body, "upload_rate_limit"))
            st.upload_rate_limit = json_get_int(body, "upload_rate_limit", st.upload_rate_limit);
        if (json_has_key(body, "connections_limit"))
            st.connections_limit = json_get_int(body, "connections_limit", st.connections_limit);
        if (json_has_key(body, "max_peers_per_torrent"))
            st.max_peers_per_torrent = json_get_int(body, "max_peers_per_torrent", st.max_peers_per_torrent);
        if (json_has_key(body, "max_uploads_per_torrent"))
            st.max_uploads_per_torrent = json_get_int(body, "max_uploads_per_torrent", st.max_uploads_per_torrent);
        if (json_has_key(body, "active_downloads"))
            st.active_downloads = json_get_int(body, "active_downloads", st.active_downloads);
        if (json_has_key(body, "active_seeds"))
            st.active_seeds = json_get_int(body, "active_seeds", st.active_seeds);
        if (json_has_key(body, "active_limit"))
            st.active_limit = json_get_int(body, "active_limit", st.active_limit);
        if (json_has_key(body, "encryption"))
            st.encryption = json_get_int(body, "encryption", st.encryption);
        if (json_has_key(body, "enable_dht"))
            st.enable_dht = json_get_bool(body, "enable_dht", st.enable_dht);
        if (json_has_key(body, "enable_lsd"))
            st.enable_lsd = json_get_bool(body, "enable_lsd", st.enable_lsd);
        if (json_has_key(body, "enable_upnp"))
            st.enable_upnp = json_get_bool(body, "enable_upnp", st.enable_upnp);
        if (json_has_key(body, "enable_natpmp"))
            st.enable_natpmp = json_get_bool(body, "enable_natpmp", st.enable_natpmp);
        if (json_has_key(body, "auto_start"))
            st.auto_start = json_get_bool(body, "auto_start", st.auto_start);
        if (json_has_key(body, "sequential_default"))
            st.sequential_default = json_get_bool(body, "sequential_default", st.sequential_default);
        session_.apply_settings(st);
        if (json_has_key(body, "save_dir")) {
            std::string dir = json_get_string(body, "save_dir");
            if (!dir.empty()) session_.set_default_save_path(dir);
        }
        SessionSettings cur = session_.settings();
        send_json(stream, res, 200, "{\"ok\":true,\"settings\":" +
                                        settings_json(cur, session_.default_save_path()) + "}");
    } else if (method == "POST" && target == "/api/remove") {
        std::string hash = json_get_string(body, "hash");
        bool del = json_get_bool(body, "delete_files", false);
        send_json(stream, res, 200, "{\"ok\":" +
                                        std::string(session_.remove(hash, del) ? "true" : "false") + "}");
    } else if (method == "GET" && target.rfind("/api/url_seeds", 0) == 0) {
        std::string hash = hash_from_query();
        auto seeds = session_.url_seeds(hash);
        std::ostringstream oss;
        oss << "{\"ok\":true,\"urls\":[";
        for (size_t i = 0; i < seeds.size(); ++i) {
            if (i) oss << ",";
            oss << "\"" << json_escape(seeds[i]) << "\"";
        }
        oss << "]}";
        send_json(stream, res, 200, oss.str());
    } else if (method == "POST" && target == "/api/url_seeds") {
        std::string hash = json_get_string(body, "hash");
        std::string action = json_get_string(body, "action");
        std::string url = json_get_string(body, "url");
        bool ok = false;
        if (action == "add") ok = session_.add_url_seed(hash, url);
        else if (action == "remove") ok = session_.remove_url_seed(hash, url);
        send_json(stream, res, ok ? 200 : 400,
                  std::string("{\"ok\":") + (ok ? "true" : "false") + "}");
    } else if (method == "GET" && target.rfind("/api/torrent_b64", 0) == 0) {
        std::string hash = hash_from_query();
        std::string b64 = session_.torrent_bencode_b64(hash);
        if (b64.empty()) {
            send_json(stream, res, 404, "{\"error\":\"metadata_pending\"}");
        } else {
            send_json(stream, res, 200,
                      "{\"ok\":true,\"base64\":\"" + b64 + "\"}");
        }
    } else if (method == "POST" && target == "/api/aria2_complete") {
        std::string hash = json_get_string(body, "hash");
        auto files = json_get_int_array(body, "files");
        // 空数组 = 清零该任务的完成标记。
        session_.set_aria2_complete_files(hash, files);
        send_json(stream, res, 200, "{\"ok\":true}");
    } else if (method == "GET" && target.rfind("/api/aria2_complete", 0) == 0) {
        std::string hash = hash_from_query();
        auto files = session_.aria2_complete_files(hash);
        std::ostringstream oss;
        oss << "{\"ok\":true,\"files\":[";
        for (size_t i = 0; i < files.size(); ++i) {
            if (i) oss << ",";
            oss << files[i];
        }
        oss << "]}";
        send_json(stream, res, 200, oss.str());
    } else {
        send_json(stream, res, 404, "{\"error\":\"not_found\"}");
    }
}

} // namespace nascab
