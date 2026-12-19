#include "torrent_session.hpp"

#include <libtorrent/add_torrent_params.hpp>
#include <libtorrent/alert_types.hpp>
#include <libtorrent/announce_entry.hpp>
#include <libtorrent/bdecode.hpp>
#include <libtorrent/bencode.hpp>
#include <libtorrent/error_code.hpp>
#include <libtorrent/file_storage.hpp>
#include <libtorrent/load_torrent.hpp>
#include <libtorrent/magnet_uri.hpp>
#include <libtorrent/mmap_disk_io.hpp>
#include <libtorrent/peer_info.hpp>
#include <libtorrent/posix_disk_io.hpp>
#include <libtorrent/pread_disk_io.hpp>
#include <libtorrent/read_resume_data.hpp>
#include <libtorrent/session_handle.hpp>
#include <libtorrent/session_params.hpp>
#include <libtorrent/session_status.hpp>
#include <libtorrent/session_stats.hpp>
#include <libtorrent/settings_pack.hpp>
#include <libtorrent/torrent_info.hpp>
#include <libtorrent/torrent_status.hpp>
#include <libtorrent/write_resume_data.hpp>

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <iterator>
#include <sstream>

namespace fs = std::filesystem;
namespace nascab {

static std::int64_t now_ms() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
               std::chrono::system_clock::now().time_since_epoch())
        .count();
}

std::string TorrentSession::hex(const lt::sha1_hash& h) {
    static const char* digits = "0123456789abcdef";
    const unsigned char* p = reinterpret_cast<const unsigned char*>(&h);
    static_assert(sizeof(lt::sha1_hash) == 20, "sha1_hash must be 20 bytes");
    std::string out;
    out.reserve(40);
    for (int i = 0; i < 20; ++i) {
        out.push_back(digits[p[i] >> 4]);
        out.push_back(digits[p[i] & 0x0f]);
    }
    return out;
}

static const char* state_name(lt::torrent_status::state_t s) {
    using st = lt::torrent_status;
    switch (s) {
        case st::checking_files: return "checking_files";
        case st::downloading_metadata: return "downloading_metadata";
        case st::downloading: return "downloading";
        case st::finished: return "finished";
        case st::seeding: return "seeding";
        case st::checking_resume_data: return "checking_resume_data";
        default: return "unknown";
    }
}

// Minimal base64 decoder (libtorrent 2.x dropped its own).
static std::vector<char> base64_decode(const std::string& in) {
    auto val_of = [](unsigned char c) -> int {
        if (c >= 'A' && c <= 'Z') return c - 'A';
        if (c >= 'a' && c <= 'z') return c - 'a' + 26;
        if (c >= '0' && c <= '9') return c - '0' + 52;
        if (c == '+') return 62;
        if (c == '/') return 63;
        return -1;
    };
    std::vector<char> out;
    out.reserve(in.size() * 3 / 4);
    std::uint32_t val = 0;
    int valb = -8;
    for (unsigned char c : in) {
        if (c == '=') break;
        int d = val_of(c);
        if (d < 0) continue;
        val = (val << 6) + static_cast<std::uint32_t>(d);
        valb += 6;
        if (valb >= 0) {
            out.push_back(static_cast<char>((val >> valb) & 0xFF));
            valb -= 8;
        }
    }
    return out;
}

TorrentSession::TorrentSession(std::string save_root, int listen_port,
                               std::string state_dir)
    : save_root_(std::move(save_root)), state_dir_(std::move(state_dir)),
      listen_port_(listen_port) {}

TorrentSession::~TorrentSession() { stop(); }

lt::settings_pack TorrentSession::build_pack(const SessionSettings& s) const {
    lt::settings_pack pack;
    pack.set_bool(lt::settings_pack::enable_dht, s.enable_dht);
    pack.set_bool(lt::settings_pack::enable_lsd, s.enable_lsd);
    pack.set_bool(lt::settings_pack::enable_natpmp, s.enable_natpmp);
    pack.set_bool(lt::settings_pack::enable_upnp, s.enable_upnp);
    // libtorrent 默认只内置一个 bootstrap 节点 dht.libtorrent.org:25401，国内网络下
    // 常被污染/不可达，DHT 冷启动可能十几分钟连不上 → 磁力取元数据极慢甚至超时。
    // 显式补充多个备用节点（dht.transmissionbt.com 实测可达）。
    pack.set_str(lt::settings_pack::dht_bootstrap_nodes,
                 "dht.transmissionbt.com:6881,"
                 "router.bittorrent.com:6881,"
                 "router.utorrent.com:6881,"
                 "dht.libtorrent.org:25401,"
                 "dht.aelitis.com:6881,"
                 "router.bt.ouinet.work:6881,"
                 "dht.thermite.net:6881,"
                 "dht.bitmagnet.io:6881,"
                 "router.bitcomet.com:6881,"
                 "dht.synology.me:6881,"
                 "bt.disconnected.me:6881,"
                 "dht.bt.wiki:6881");
    // uTP + TCP both enabled by default; prefer TCP for throughput on NAS.
    pack.set_int(lt::settings_pack::mixed_mode_algorithm,
                 int(lt::settings_pack::prefer_tcp));
    pack.set_int(lt::settings_pack::max_out_request_queue, 5000);
    pack.set_int(lt::settings_pack::request_timeout, 8);
    pack.set_int(lt::settings_pack::peer_timeout, 60);
    // 多个 peer 共用出口 IP（CGNAT / 小区宽带）很常见，禁止同 IP 多连接会
    // 直接丢掉大量可用 peer，边下边播常表现为"完全没有速度"。
    pack.set_bool(lt::settings_pack::allow_multiple_connections_per_ip, true);
    // 全部 tracker 并行通告：磁力取元数据/找 peer 不再排队等单个 tracker 超时，
    // 是磁力解析速度提升最大的一项。
    pack.set_bool(lt::settings_pack::announce_to_all_trackers, true);
    pack.set_bool(lt::settings_pack::announce_to_all_tiers, true);
    // DHT announce 间隔从默认 15 分钟缩短到 1 分钟，冷启动后更快积累可用节点。
    pack.set_int(lt::settings_pack::dht_announce_interval, 60);
    // 新任务首个 tracker 响应后立刻并发连接更多 peer（默认 20），磁力取元数据
    // 与边下边播首包都受益；255 为协议上限。
    pack.set_int(lt::settings_pack::torrent_connect_boost, 255);
    // peer 列表上限（默认 3000）：热门资源 peer 多、快速轮换需要更大候选池。
    pack.set_int(lt::settings_pack::max_peerlist_size, 30000);
    // 连接超时从默认 15s 降到 8s：死 peer 尽快淘汰，空出连接槽给可用 peer。
    pack.set_int(lt::settings_pack::peer_connect_timeout, 8);
    // 元数据与数据下载并发磁盘 I/O 线程，机械盘/NAS 上避免 hashing 堵塞下载。
    pack.set_int(lt::settings_pack::aio_threads, 16);
    pack.set_int(lt::settings_pack::hashing_threads, 8);
    // ---- 磁盘 IO（NAS 机械盘的关键瓶颈）----
    // 2.x 已移除旧的 cache_size / cache_expiry（ABI=1 才有），能调的是写队列深度：
    // 机械盘随机写只有几 MB/s，队列太浅（默认约 16MB）时磁盘一慢就反压回网络层，
    // 表现为 "peer 很多但速度上不去、系统还卡"。放宽到 256MB 让下载不必等磁盘。
    pack.set_int(lt::settings_pack::max_queued_disk_bytes, 256 * 1024 * 1024);
    // 按 4MiB extent 连续下载相邻 piece，把机械盘的随机写转成近似顺序写，
    // 磁头寻道次数大幅减少（对 piece 较小的大文件种子效果最明显）。
    pack.set_bool(lt::settings_pack::piece_extent_affinity, true);
    // 文件句柄池（默认 40）：多任务 × 多文件时避免反复 open/close。
    pack.set_int(lt::settings_pack::file_pool_size, 256);
    // 把刚读过的 piece 通过 SUGGEST 提示给 peer，边下边播时提高读命中率。
    pack.set_int(lt::settings_pack::suggest_mode,
                 int(lt::settings_pack::suggest_read_cache));
    pack.set_int(lt::settings_pack::download_rate_limit, s.download_rate_limit);
    pack.set_int(lt::settings_pack::upload_rate_limit, s.upload_rate_limit);
    pack.set_int(lt::settings_pack::connections_limit, s.connections_limit);
    pack.set_int(lt::settings_pack::active_downloads, s.active_downloads);
    pack.set_int(lt::settings_pack::active_seeds, s.active_seeds);
    pack.set_int(lt::settings_pack::active_limit, s.active_limit);
    // DHT/tracker 通告上限（默认 88 / 1600）：任务数一旦超过这个量，超出的任务
    // 完全不会被通告到 DHT，表现为"后加的磁力永远找不到 peer"。本项目任务数远小于
    // 这个量级，放开限制让每个任务都参与节点发现。
    pack.set_int(lt::settings_pack::active_dht_limit, -1);
    pack.set_int(lt::settings_pack::active_tracker_limit, -1);
    const auto enc = s.encryption <= 0
                         ? lt::settings_pack::pe_disabled
                         : (s.encryption >= 2 ? lt::settings_pack::pe_forced
                                              : lt::settings_pack::pe_enabled);
    pack.set_int(lt::settings_pack::in_enc_policy, int(enc));
    pack.set_int(lt::settings_pack::out_enc_policy, int(enc));
    pack.set_int(lt::settings_pack::alert_mask, static_cast<int>(static_cast<std::uint32_t>(lt::alert_category::all)));
    return pack;
}

// 存储后端选择。libtorrent 在 Windows 上默认用 mmap_disk_io（多线程 + 内存映射），
// 但在机械盘/网络盘上 mmap 的随机写与缺页回收反而更差，表现为磁盘占用高、
// 下载速度上不去。posix/pread 是单线程/多线程的 read+write 路径，顺序写更稳。
// 默认保持 libtorrent 的原生选择（不改变现有行为），可用环境变量切换后实测：
//   NASCAB_LT_DISK_IO=posix | pread | mmap
// 只有通过环境变量显式指定时才覆盖。
static void apply_disk_io_constructor(lt::session_params& params) {
    const char* mode = std::getenv("NASCAB_LT_DISK_IO");
    if (!mode || !*mode) return;
    const std::string m(mode);
    if (m == "posix") {
        params.disk_io_constructor = &lt::posix_disk_io_constructor;
    } else if (m == "pread") {
        params.disk_io_constructor = &lt::pread_disk_io_constructor;
    } else if (m == "mmap") {
        params.disk_io_constructor = &lt::mmap_disk_io_constructor;
    }
}

void TorrentSession::start() {
    if (running_.exchange(true)) return;

    lt::settings_pack pack;
    {
        std::lock_guard<std::mutex> lk(settings_mutex_);
        pack = build_pack(settings_);
    }
    pack.set_str(lt::settings_pack::listen_interfaces,
                 "0.0.0.0:" + std::to_string(listen_port_) +
                     ",[::]:" + std::to_string(listen_port_));

    std::error_code ec;
    fs::create_directories(save_root_, ec);

    // 状态目录：续传文件（.resume）与元数据缓存（.torrent）以及 DHT 路由表。
    // 未显式指定时沿用旧行为，放在 save_root 的父目录下。
    fs::path state_root = state_dir_.empty() ? fs::path(save_root_).parent_path()
                                             : fs::u8path(state_dir_);
    if (!state_root.empty()) {
        resume_dir_ = (state_root / "resume").string();
        fs::create_directories(fs::u8path(resume_dir_), ec);
    }

    // 侧车重启热启动：恢复上一次持久化的 DHT 路由表，DHT 立刻可用，
    // 不用每次从 0 节点慢慢 bootstrap（首次运行没有该文件，走正常引导）。
    bool restored_dht = false;
    try {
        if (!state_root.empty()) {
            dht_state_path_ = (state_root / "dht_state.dat").string();
            std::ifstream f(fs::u8path(dht_state_path_), std::ios::binary);
            if (f.good()) {
                std::vector<char> buf((std::istreambuf_iterator<char>(f)),
                                      std::istreambuf_iterator<char>());
                if (!buf.empty()) {
                    lt::session_params saved =
                        lt::read_session_params(lt::span<char const>(buf.data(), buf.size()));
                    saved.settings = std::move(pack);
                    apply_disk_io_constructor(saved);
                    session_ = std::make_unique<lt::session>(std::move(saved));
                    restored_dht = true;
                }
            }
        }
    } catch (...) {
        dht_state_path_.clear();
    }

    if (!restored_dht) {
        lt::session_params params(std::move(pack));
        apply_disk_io_constructor(params);
        session_ = std::make_unique<lt::session>(std::move(params));
    }

    alert_thread_ = std::thread([this] { alert_loop(); });

    // 恢复上次退出时持久化的任务：不重新校验、进度不丢，重启即续传。
    try { restore_resume_data(); } catch (...) {}
}

void TorrentSession::save_dht_state() {
    if (!session_ || dht_state_path_.empty()) return;
    try {
        lt::session_params sp = session_->session_state(lt::session_handle::save_dht_state);
        std::vector<char> buf = lt::write_session_params_buf(
            sp, lt::session_handle::save_dht_state);
        if (buf.empty()) return;
        fs::path dst = fs::u8path(dht_state_path_);
        fs::path tmp = dst;
        tmp += ".tmp";
        {
            std::ofstream f(tmp, std::ios::binary | std::ios::trunc);
            if (!f.good()) return;
            f.write(buf.data(), static_cast<std::streamsize>(buf.size()));
            if (!f.good()) return;
        }
        std::error_code ec;
        fs::rename(tmp, dst, ec);
        if (ec) {
            fs::remove(dst, ec);
            fs::rename(tmp, dst, ec);
            if (ec) fs::remove(tmp, ec);
        }
    } catch (...) {
    }
}

void TorrentSession::stop() {
    if (!running_.exchange(false)) return;
    // 退出前先把所有任务的续传数据落盘：否则侧车重启后任务全部丢失、
    // 进度还需重新校验（大文件校验在机械盘上要跑很久）。
    save_resume_data_blocking(3000);
    if (session_) session_->abort();
    if (alert_thread_.joinable()) alert_thread_.join();
    save_dht_state();
    session_.reset();
}

std::string TorrentSession::resume_path(const std::string& infohash) const {
    if (resume_dir_.empty()) return std::string();
    return (fs::u8path(resume_dir_) / (infohash + ".resume")).string();
}

std::string TorrentSession::torrent_path(const std::string& infohash) const {
    if (resume_dir_.empty()) return std::string();
    return (fs::u8path(resume_dir_) / (infohash + ".torrent")).string();
}

// 续传文件同时充当元数据缓存：里面带 info dict（save_info_dict），
// 所以重复添加同一磁力可以直接 add_torrent 跳过 DHT 取元数据。
bool TorrentSession::read_resume(const std::string& infohash,
                                 lt::add_torrent_params& out) const {
    std::string p = resume_path(infohash);
    if (!p.empty()) {
        std::ifstream f(fs::u8path(p), std::ios::binary);
        if (f.good()) {
            std::vector<char> buf((std::istreambuf_iterator<char>(f)),
                                  std::istreambuf_iterator<char>());
            if (!buf.empty()) {
                lt::error_code ec;
                lt::add_torrent_params atp =
                    lt::read_resume_data(lt::span<char const>(buf.data(), buf.size()), ec);
                if (!ec) {
                    out = std::move(atp);
                    return true;
                }
            }
        }
    }
    // 没有 .resume 时退回 .torrent 缓存（只省掉取元数据这一步）。
    std::string tp = torrent_path(infohash);
    if (!tp.empty()) {
        std::ifstream f(fs::u8path(tp), std::ios::binary);
        if (f.good()) {
            std::vector<char> buf((std::istreambuf_iterator<char>(f)),
                                  std::istreambuf_iterator<char>());
            if (!buf.empty()) {
                lt::error_code ec;
                lt::add_torrent_params atp = lt::load_torrent_buffer(
                    lt::span<char const>(buf.data(), buf.size()), ec,
                    lt::load_torrent_limits{});
                if (!ec) {
                    out = std::move(atp);
                    return true;
                }
            }
        }
    }
    return false;
}

void TorrentSession::write_resume_files(lt::add_torrent_params const& atp) {
    if (resume_dir_.empty()) return;
    const std::string ih = hex(atp.info_hashes.v1);
    if (ih.empty()) return;
    try {
        // 续传数据（含 info dict + 已完成 piece 位图）。
        std::vector<char> rbuf = lt::write_resume_data_buf(atp);
        if (!rbuf.empty()) {
            fs::path dst = fs::u8path(resume_path(ih));
            fs::path tmp = dst;
            tmp += ".tmp";
            {
                std::ofstream f(tmp, std::ios::binary | std::ios::trunc);
                if (f.good()) {
                    f.write(rbuf.data(), static_cast<std::streamsize>(rbuf.size()));
                }
            }
            if (fs::exists(tmp)) {
                std::error_code ec;
                fs::rename(tmp, dst, ec);
                if (ec) {
                    fs::remove(dst, ec);
                    fs::rename(tmp, dst, ec);
                }
            }
        }
        // 单独的 .torrent 缓存：v2 种子可能缺 piece layer，允许缺失。
        if (!atp.ti) return;
        std::vector<char> tbuf = lt::write_torrent_file_buf(
            atp, lt::write_flags::allow_missing_piece_layer);
        if (tbuf.empty()) return;
        fs::path dst = fs::u8path(torrent_path(ih));
        fs::path tmp = dst;
        tmp += ".tmp";
        {
            std::ofstream f(tmp, std::ios::binary | std::ios::trunc);
            if (f.good()) f.write(tbuf.data(), static_cast<std::streamsize>(tbuf.size()));
        }
        if (fs::exists(tmp)) {
            std::error_code ec;
            fs::rename(tmp, dst, ec);
            if (ec) {
                fs::remove(dst, ec);
                fs::rename(tmp, dst, ec);
            }
        }
    } catch (...) {
    }
}

void TorrentSession::handle_resume_alert(lt::alert* a) {
    if (auto* rd = lt::alert_cast<lt::save_resume_data_alert>(a)) {
        write_resume_files(rd->params);
        pending_resume_saves_.fetch_sub(1);
        return;
    }
    if (lt::alert_cast<lt::save_resume_data_failed_alert>(a)) {
        pending_resume_saves_.fetch_sub(1);
    }
}

void TorrentSession::request_save_resume_data() {
    if (!session_) return;
    std::vector<lt::torrent_handle> hs;
    {
        std::shared_lock<std::shared_mutex> lk(mutex_);
        for (auto& kv : handles_) hs.push_back(kv.second);
    }
    for (auto& h : hs) {
        if (!h.is_valid()) continue;
        try {
            pending_resume_saves_.fetch_add(1);
            // only_if_modified：文件/状态没变化时 libtorrent 直接回 failed alert，
            // 不写盘。做种的完成种子因此不会每 30 秒被写一次（机械盘上的无谓 IO）。
            h.save_resume_data(lt::torrent_handle::save_info_dict
                | lt::torrent_handle::only_if_modified);
        } catch (...) {
            pending_resume_saves_.fetch_sub(1);
        }
    }
}

// 等待本轮 save_resume_data 的 alert 落盘完成（退出/暂停时用）。
void TorrentSession::save_resume_data_blocking(int timeout_ms) {
    if (!session_) return;
    request_save_resume_data();
    auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeout_ms);
    while (pending_resume_saves_.load() > 0) {
        if (std::chrono::steady_clock::now() > deadline) break;
        std::vector<lt::alert*> batch;
        session_->pop_alerts(&batch);
        for (lt::alert* a : batch) handle_resume_alert(a);
        if (pending_resume_saves_.load() <= 0) break;
        std::this_thread::sleep_for(std::chrono::milliseconds(50));
    }
}

void TorrentSession::erase_persisted(const std::string& infohash) {
    if (resume_dir_.empty()) return;
    std::error_code ec;
    fs::remove(fs::u8path(resume_path(infohash)), ec);
    fs::remove(fs::u8path(torrent_path(infohash)), ec);
}

void TorrentSession::restore_resume_data() {
    if (!session_ || resume_dir_.empty()) return;
    std::error_code ec;
    if (!fs::exists(fs::u8path(resume_dir_), ec)) return;
    int n = 0;
    for (const auto& entry : fs::directory_iterator(fs::u8path(resume_dir_), ec)) {
        if (ec) break;
        if (!entry.is_regular_file()) continue;
        if (entry.path().extension() != ".resume") continue;
        std::string stem = entry.path().stem().string();
        if (stem.size() != 40) continue;
        try {
            lt::add_torrent_params atp;
            if (!read_resume(stem, atp)) continue;
            // paused / auto_managed 等状态已在 resume data 里，这里只补一个空的
            // save_path（老版本写入的记录可能没带），不覆盖任务的暂停态。
            atp.save_path = atp.save_path.empty() ? save_root_ : atp.save_path;
            lt::torrent_handle h = session_->add_torrent(std::move(atp));
            {
                std::unique_lock<std::shared_mutex> lk(mutex_);
                handles_[stem] = h;
            }
            apply_per_torrent_limits(h);
            ++n;
        } catch (...) {
        }
    }
    if (n > 0) {
        std::cout << "[libtorrent-sidecar] restored " << n << " torrent(s) from resume data\n";
    }
}

void TorrentSession::apply_per_torrent_limits(lt::torrent_handle h) const {
    if (!h.is_valid()) return;
    SessionSettings s = settings();
    try {
        h.set_max_connections(std::max(1, s.max_peers_per_torrent));
        h.set_max_uploads(std::max(1, s.max_uploads_per_torrent));
    } catch (...) {}
}

void TorrentSession::alert_loop() {
    auto metrics = lt::session_stats_metrics();
    int dht_idx = -1;
    for (const auto& m : metrics) {
        if (m.name && std::string(m.name) == "dht.dht_nodes") {
            dht_idx = m.value_index;
            break;
        }
    }
    int tick = 0;
    auto last_dht_save = std::chrono::steady_clock::now();
    auto last_resume_save = std::chrono::steady_clock::now();
    while (running_.load()) {
        std::vector<lt::alert*> batch;
        session_->pop_alerts(&batch);
        if (++tick >= 10) {
            tick = 0;
            try { session_->post_session_stats(); } catch (...) {}
            auto now = std::chrono::steady_clock::now();
            if (now - last_dht_save >= std::chrono::seconds(60)) {
                last_dht_save = now;
                save_dht_state();
            }
            // 续传数据每 30 秒落盘一次：崩溃/被杀（含守护进程强制重启）时最多
            // 丢 30 秒的进度位图，而不是全部重新校验。
            if (now - last_resume_save >= std::chrono::seconds(30)) {
                last_resume_save = now;
                request_save_resume_data();
            }
        }
        for (lt::alert* a : batch) {
            if (auto* ssa = lt::alert_cast<lt::session_stats_alert>(a)) {
                if (dht_idx >= 0) {
                    auto counters = ssa->counters();
                    if (dht_idx < static_cast<int>(counters.size())) {
                        dht_nodes_.store(static_cast<int>(counters[static_cast<std::size_t>(dht_idx)]));
                    }
                }
                continue;
            }
            if (auto* rd = lt::alert_cast<lt::save_resume_data_alert>(a)) {
                write_resume_files(rd->params);
                pending_resume_saves_.fetch_sub(1);
                continue;
            }
            if (lt::alert_cast<lt::save_resume_data_failed_alert>(a)) {
                pending_resume_saves_.fetch_sub(1);
                continue;
            }
            if (auto* lf = lt::alert_cast<lt::listen_failed_alert>(a)) {
                listen_ok_.store(false);
                listen_error_.store(lf->error.value());
                continue;
            }
            if (lt::alert_cast<lt::listen_succeeded_alert>(a)) {
                listen_ok_.store(true);
                listen_error_.store(0);
                continue;
            }
            if (lt::alert_cast<lt::portmap_alert>(a)) {
                portmap_ok_.store(true);
                portmap_errors_.store(0);
                continue;
            }
            if (lt::alert_cast<lt::portmap_error_alert>(a)) {
                portmap_errors_.fetch_add(1);
                continue;
            }
            if (auto* mr = lt::alert_cast<lt::metadata_received_alert>(a)) {
                std::string ih = hex(mr->handle.info_hashes().v1);
                std::vector<int> sel;
                std::vector<int> full;
                bool has_sel = false;
                bool has_full = false;
                bool has_seq = false;
                bool seq = false;
                {
                    std::lock_guard<std::mutex> lk(pending_mutex_);
                    auto it = pending_priorities_.find(ih);
                    if (it != pending_priorities_.end()) {
                        sel = it->second;
                        pending_priorities_.erase(it);
                        has_sel = true;
                    }
                    auto itf = pending_full_priorities_.find(ih);
                    if (itf != pending_full_priorities_.end()) {
                        full = itf->second;
                        pending_full_priorities_.erase(itf);
                        has_full = true;
                    }
                    auto its = pending_sequential_.find(ih);
                    if (its != pending_sequential_.end()) {
                        seq = its->second;
                        pending_sequential_.erase(its);
                        has_seq = true;
                    }
                }
                if (has_sel) apply_priorities_to_handle(mr->handle, sel);
                if (has_full) apply_full_priorities_to_handle(mr->handle, full);
                if (has_seq) {
                    if (seq) mr->handle.set_flags(lt::torrent_flags::sequential_download);
                    else mr->handle.unset_flags(lt::torrent_flags::sequential_download);
                }
                apply_per_torrent_limits(mr->handle);
                // 拿到元数据后立刻落一份 .torrent 缓存：下次添加同一磁力可以
                // 跳过 DHT/peer 取元数据（0 秒解析）。
                try {
                    pending_resume_saves_.fetch_add(1);
                    mr->handle.save_resume_data(lt::torrent_handle::save_info_dict);
                } catch (...) { pending_resume_saves_.fetch_sub(1); }
            }
        }
        batch.clear(); // consume; read_piece data already lands on disk
        std::this_thread::sleep_for(std::chrono::milliseconds(150));
    }
}

void TorrentSession::apply_priorities_to_handle(lt::torrent_handle h,
                                                const std::vector<int>& select_files) const {
    auto ti_ptr = h.torrent_file();
    if (!ti_ptr) return;
    int n = ti_ptr->layout().num_files();
    if (n <= 0) return;
    std::vector<lt::download_priority_t> prio(static_cast<size_t>(n), lt::dont_download);
    for (int idx : select_files) {
        if (idx >= 0 && idx < n) prio[static_cast<size_t>(idx)] = lt::default_priority;
    }
    h.prioritize_files(prio);
}

void TorrentSession::apply_full_priorities_to_handle(lt::torrent_handle h,
                                                     const std::vector<int>& priorities) const {
    auto ti_ptr = h.torrent_file();
    if (!ti_ptr) return;
    int n = ti_ptr->layout().num_files();
    if (n <= 0) return;
    std::vector<lt::download_priority_t> prio(static_cast<size_t>(n), lt::default_priority);
    for (int i = 0; i < n && i < static_cast<int>(priorities.size()); ++i) {
        int v = std::clamp(priorities[static_cast<size_t>(i)], 0, 7);
        prio[static_cast<size_t>(i)] = lt::download_priority_t(static_cast<std::uint8_t>(v));
    }
    h.prioritize_files(prio);
}

lt::torrent_handle TorrentSession::find_handle(const std::string& infohash) const {
    std::shared_lock<std::shared_mutex> lk(mutex_);
    auto it = handles_.find(infohash);
    return it == handles_.end() ? lt::torrent_handle{} : it->second;
}

AddResult TorrentSession::add(const std::string& source, bool is_base64,
                              const std::vector<int>& select_files, bool paused,
                              const std::string& save_path, bool sequential,
                              bool metadata_only) {
    AddResult out;
    if (!session_) { out.error = "session_not_started"; return out; }
    try {
        std::string target_dir = save_path.empty() ? default_save_path() : save_path;
        {
            std::error_code ec;
            fs::create_directories(target_dir, ec);
        }
        lt::torrent_handle h;
        if (is_base64) {
            std::vector<char> bytes = base64_decode(source);
            lt::error_code ec;
            lt::add_torrent_params atp = lt::load_torrent_buffer(
                lt::span<char const>(bytes.data(), bytes.size()), ec,
                lt::load_torrent_limits{});
            if (ec) { out.error = "invalid_torrent: " + ec.message(); return out; }
            atp.flags &= ~lt::torrent_flags::paused;
            if (metadata_only) {
                // 只取元数据：不暂停（否则不连 peer/tracker），但默认不下载任何文件
                // 数据，等用户选好文件后再 set_file_priorities 真正开始下载。
                atp.flags &= ~lt::torrent_flags::auto_managed;
                atp.flags |= lt::torrent_flags::default_dont_download;
            } else if (paused) {
                // auto_managed 会让队列管理器立刻把任务恢复下载，必须一起去掉，
                // 否则"添加时暂停"形同虚设。
                atp.flags &= ~lt::torrent_flags::auto_managed;
                atp.flags |= lt::torrent_flags::paused;
            }
            if (!select_files.empty()) atp.flags &= ~lt::torrent_flags::default_dont_download;
            atp.save_path = target_dir;
            // 完整预分配（机械盘）：大文件按最终长度一次性占位，避免边下边长造成的
            // 严重碎片——碎片化的大文件顺序读会退化成随机读，直接影响边下边播。
            // metadata_only 只取元数据、不写盘，保持 sparse 以免提前占用整盘空间。
            if (!metadata_only) atp.storage_mode = lt::storage_mode_allocate;
            // 已在会话里的种子不要当错误：重复添加（例如先 metadata_only 加过、
            // 再从磁力列表点播放）应该复用已有句柄，否则前端只看到 add 失败、
            // 任务永远不会启动。
            const std::string want_hash = hex(atp.info_hashes.v1);
            h = find_handle(want_hash);
            if (!h.is_valid()) {
                // 同一 .torrent 再次添加时也复用续传位图，避免重复校验大文件。
                lt::add_torrent_params cached;
                if (read_resume(want_hash, cached) && cached.ti) {
                    cached.save_path = target_dir;
                    if (!metadata_only) cached.storage_mode = lt::storage_mode_allocate;
                    cached.flags &= ~lt::torrent_flags::paused;
                    if (metadata_only) {
                        cached.flags &= ~lt::torrent_flags::auto_managed;
                        cached.flags |= lt::torrent_flags::default_dont_download;
                    } else {
                        // 普通添加要从头开始下：清掉上次 metadata_only 留下的
                        // "默认不下载"标记与全 0 文件优先级，否则缓存复用后任务
                        // 会一直停在 0 速度（文件优先级 0 = 不下载）。
                        cached.flags &= ~lt::torrent_flags::default_dont_download;
                        cached.file_priorities.clear();
                        if (paused) {
                            cached.flags &= ~lt::torrent_flags::auto_managed;
                            cached.flags |= lt::torrent_flags::paused;
                        }
                    }
                    atp = std::move(cached);
                }
                h = session_->add_torrent(std::move(atp));
            }
        } else {
            lt::error_code mec;
            lt::add_torrent_params atp = lt::parse_magnet_uri(source, mec);
            if (mec) { out.error = "invalid_magnet: " + mec.message(); return out; }
            // Seed magnet adds with a handful of reliable public trackers so metadata
            // can be fetched even when the link carries none.
            static const char* kDefaultTrackers[] = {
                "udp://open.stealth.si:80/announce",
                "http://tracker.opentrackr.org:1337/announce",
                "udp://tracker.opentrackr.org:1337/announce",
                "udp://tracker.torrent.eu.org:451/announce",
                "udp://open.tracker.cl:1337/announce",
                "udp://open.demonii.com:1337/announce",
                "http://open.tracker.cl:1337/announce",
                "udp://tracker.qu.ax:6969/announce",
                "http://tracker.qu.ax:6969/announce",
                "udp://tracker.corpscorp.online:80/announce",
                "udp://tracker-udp.gbitt.info:80/announce",
                "udp://tracker.theoks.net:6969/announce",
                "udp://tracker.startwork.cv:1337/announce",
                "udp://tracker.bittor.pw:1337/announce",
                "http://tracker2.dler.org:80/announce",
                "udp://tracker2.dler.org:80/announce",
                "udp://tracker.dler.org:6969/announce",
                "http://tracker.dler.org:6969/announce",
                "http://tracker.dler.com:6969/announce",
                "udp://explodie.org:6969/announce",
                "udp://tracker.t-rb.org:6969/announce",
                "udp://tracker.ixuexi.click:6969/announce",
                "udp://tracker.edkj.club:6969/announce",
                "https://tracker.aburaya.live:443/announce",
                "https://track3r.site:443/announce",
                "https://t1.hloli.org:443/announce",
                "http://tracker.edkj.club:6969/announce",
                "udp://tracker.tryhackx.org:6969/announce",
                "udp://tracker.peerfect.org:6969/announce",
                "udp://tracker.opentrackr.com:6969/announce",
                "udp://tracker.ilibr.org:6969/announce",
                "udp://mail.segso.net:6969/announce",
                "udp://tracker.ducks.party:1984/announce",
                "http://tracker.renfei.net:8080/announce",
                "udp://tracker.nyaa.vc:6969/announce",
                "udp://tracker.gmi.gd:6969/announce",
                "https://tracker.pmman.tech:443/announce",
                "https://ht.therarbg.to:443/announce",
                "udp://retracker01-msk-virt.corbina.net:80/announce",
                "udp://bittorrent-tracker.e-n-c-r-y-p-t.net:1337/announce",
                "udp://tracker.flatuslifir.is:6969/announce",
                "udp://t.overflow.biz:6969/announce",
                "http://t.overflow.biz:6969/announce",
                "udp://tracker.wildkat.net:6969/announce",
                "udp://evan.im:6969/announce",
                "udp://tracker.004430.xyz:1337/announce",
                "udp://tr4ck3r.duckdns.org:6969/announce",
                "udp://ns575949.ip-51-222-82.net:6969/announce",
                "https://tracker.nekomi.cn:443/announce",
                "https://004430.xyz:443/announce",
                "http://004430.xyz:80/announce",
                "udp://tracker.skynetcloud.site:6969/announce",
                "udp://tracker.fnix.net:6969/announce",
                "udp://tracker.filemail.com:6969/announce",
                "udp://seedpeer.net:6969/announce",
                "udp://open.ftorrent.com:443/announce",
                "udp://martin-gebhardt.eu:25/announce",
                "https://tracker.7471.top:443/announce",
                "http://tracker.mywaifu.best:6969/announce",
                "http://tracker.dhitechnical.com:6969/announce",
                "udp://tracker.23794.top:6969/announce",
                "udp://admin.52ywp.com:6969/announce",
                "https://tracker.zhuqiy.com:443/announce",
                "https://tracker.gcrenwp.top:443/announce",
                "https://open.ftorrent.com:443/announce",
                "http://tracker.23794.top:6969/announce",
                "udp://udp.tracker.linvk.com:6969/announce",
                "udp://tracker.torrents.observer:80/announce",
                "udp://tracker.okade.pro:1337/announce",
                "udp://tracker.nyaa.net:6969/announce",
                "udp://tracker.evergarden.uk:1914/announce",
                "udp://tracker.cn.nyaa.net:6969/announce",
                "udp://tracker.bunk.im:6969/announce",
                "udp://tr3.ysagin.top:2715/announce",
                "udp://tr.btube3.com:2010/announce",
                "udp://opentracker.lain.moscow:6969/announce",
                "udp://kolankoalastree.newtrackon.co.nz:1337/announce",
                "https://tracker.foreverpirates.co:443/announce",
                "https://tr.nyacat.pw:443/announce",
                "http://tracker.zhuqiy.dgj055.icu:80/announce",
                "http://tracker.okade.pro:1337/announce",
                "http://tr.nyacat.pw:80/announce",
                "http://tr.highstar.shop:80/announce",
                "http://opentracker.lain.moscow:6969/announce",
                "udp://whybother.torrentonline.cc:42069/announce",
                "udp://tracker.playground.ru:6969/announce",
                "udp://t2.itrus.su:1212/announce",
                "udp://t1.itrus.su:1212/announce",
                "udp://ipv4announce.sktorrent.eu:6969/announce",
                "udp://archive.torrentonline.cc:42069/announce",
                "https://tycho.sytes.net:443/announce",
                "https://t.213891.xyz:443/announce",
                "http://1337.abcvg.info:80/announce",
                "udp://tracker.openbittorrent.com:6969/announce",
                "udp://exodus.desync.com:6969/announce",
                "udp://tracker.tiny-vps.com:6969/announce",
                "https://tracker.tamersunion.org:443/announce",
                "http://tracker.openbittorrent.com:80/announce",
            };
            for (const char* url : kDefaultTrackers) {
                bool exists = false;
                for (const auto& t : atp.trackers)
                    if (t == url) { exists = true; break; }
                if (!exists) atp.trackers.emplace_back(url);
            }
            atp.save_path = target_dir;
            // 同 base64 分支：拿到元数据后按最终长度预分配，减少机械盘碎片。
            if (!metadata_only) atp.storage_mode = lt::storage_mode_allocate;
            atp.flags &= ~lt::torrent_flags::paused;
            if (metadata_only) {
                // 只取元数据：不暂停（否则不连 peer/tracker），但默认不下载任何文件
                // 数据，等用户选好文件后再 set_file_priorities 真正开始下载。
                atp.flags &= ~lt::torrent_flags::auto_managed;
                atp.flags |= lt::torrent_flags::default_dont_download;
            } else if (paused) {
                atp.flags &= ~lt::torrent_flags::auto_managed;
                atp.flags |= lt::torrent_flags::paused;
            }
            // 已在会话里的磁力任务复用句柄：重复 add 会抛 duplicate torrent，
            // 前端只看到"添加失败"且任务永远不会启动（先 metadata_only 加过、
            // 再从磁力列表点播放就会踩到）。
            const std::string want_hash = hex(atp.info_hashes.v1);
            h = find_handle(want_hash);
            if (!h.is_valid()) {
                // 元数据缓存：这个 infohash 之前下载过（.resume/.torrent 在
                // resume 目录），直接复用本地元数据 + 已完成 piece 位图，
                // 不走 DHT/peer 取元数据，实现"0 秒解析 + 免校验续传"。
                lt::add_torrent_params cached;
                if (read_resume(want_hash, cached)) {
                    // 本次请求的意图覆盖缓存里的状态。
                    cached.save_path = target_dir;
                    if (!metadata_only) cached.storage_mode = lt::storage_mode_allocate;
                    cached.flags &= ~lt::torrent_flags::paused;
                    if (metadata_only) {
                        cached.flags &= ~lt::torrent_flags::auto_managed;
                        cached.flags |= lt::torrent_flags::default_dont_download;
                    } else {
                        // 普通添加要从头开始下：清掉上次 metadata_only 留下的
                        // "默认不下载"标记与全 0 文件优先级，否则缓存复用后任务
                        // 会立刻判定 finished（没有想下的 piece）而停住。
                        cached.flags &= ~lt::torrent_flags::default_dont_download;
                        cached.file_priorities.clear();
                        if (paused) {
                            cached.flags &= ~lt::torrent_flags::auto_managed;
                            cached.flags |= lt::torrent_flags::paused;
                        }
                    }
                    atp = std::move(cached);
                }
                h = session_->add_torrent(std::move(atp));
            } else {
                // 复用已有任务时按本次请求意图调整状态：普通添加要真正开始下载，
                // 暂停请求要真的暂停，选中的文件与顺序下载同样生效。
                try {
                    if (!metadata_only) {
                        h.unset_flags(lt::torrent_flags::default_dont_download);
                        // 先 metadata_only 加过再点下载时，文件优先级已被写成 0，
                        // 只清标记不够：必须把优先级显式恢复为默认值，否则任务
                        // 立刻判定 finished（没有想下的 piece）而停在 0 速度。
                        if (select_files.empty()) {
                            if (auto ti_live = h.torrent_file()) {
                                h.prioritize_files(std::vector<lt::download_priority_t>(
                                    size_t(ti_live->num_files()), lt::default_priority));
                            }
                        }
                        if (paused) {
                            h.set_flags(lt::torrent_flags::paused);
                            h.unset_flags(lt::torrent_flags::auto_managed);
                        } else {
                            h.unset_flags(lt::torrent_flags::paused);
                            h.unset_flags(lt::torrent_flags::auto_managed);
                        }
                    }
                    if (!select_files.empty()) apply_priorities_to_handle(h, select_files);
                    if (sequential) h.set_flags(lt::torrent_flags::sequential_download);
                } catch (...) {}
            }
        }

        out.infohash = hex(h.info_hashes().v1);
        out.name = h.status().name;
        out.ok = true;
        {
            std::unique_lock<std::shared_mutex> lk(mutex_);
            handles_[out.infohash] = h;
        }
        apply_per_torrent_limits(h);
        if (sequential) h.set_flags(lt::torrent_flags::sequential_download);
        if (!is_base64) {
            // 磁力：立刻催一次 DHT 与 tracker 通告，尽快拿到 peer / 元数据
            try { h.force_dht_announce(); } catch (...) {}
            try { h.force_reannounce(0); } catch (...) {}
        }

        auto ti_ptr = h.torrent_file();
        if (ti_ptr) {
            out.name = ti_ptr->name();
            const lt::file_storage& files = ti_ptr->layout();
            for (int i = 0; i < files.num_files(); ++i) {
                FileItem f;
                f.index = i;
                f.path = files.file_path(lt::file_index_t(i));
                f.size = files.file_size(lt::file_index_t(i));
                f.offset = files.file_offset(lt::file_index_t(i));
                out.files.push_back(std::move(f));
            }
        }
        if (!select_files.empty()) {
            if (ti_ptr) {
                apply_priorities_to_handle(h, select_files);
            } else {
                std::lock_guard<std::mutex> lk(pending_mutex_);
                pending_priorities_[out.infohash] = select_files;
            }
        }
    } catch (const std::exception& e) {
        out.error = e.what();
    }
    return out;
}

TorrentItem TorrentSession::make_item(const std::string& infohash, lt::torrent_status const& st) {
    TorrentItem it;
    it.infohash = infohash;
    it.name = st.name;
    it.total_size = st.total;
    // libtorrent 的 progress/is_finished 以 total_wanted 为分母，而 total_wanted
    // 会随文件优先级变化：metadata_only 添加（全部文件 priority 0）或用户还没勾
    // 任何文件时它是 0，库于是算出 progress=1 / is_finished=true，界面就会把
    // "等待选文件"显示成"已完成 100%"。这里改为自己按 wanted 集合算进度，并把
    // "有元数据但没有任何想下的字节"单独识别成 awaiting_files。
    it.wanted_size = st.total_wanted;
    it.awaiting_files = st.has_metadata && st.total_wanted <= 0;
    if (st.total_wanted > 0) {
        double ratio = static_cast<double>(st.total_wanted_done) /
                       static_cast<double>(st.total_wanted);
        it.progress = ratio < 0.0 ? 0.0 : (ratio > 1.0 ? 1.0 : ratio);
    } else {
        it.progress = 0.0;
    }
    it.download_rate = st.download_rate;
    it.upload_rate = st.upload_rate;
    it.num_peers = st.num_peers;
    it.num_seeds = st.num_seeds;
    it.num_connections = st.num_connections;
    it.paused = static_cast<bool>(st.flags & lt::torrent_flags::paused);
    // is_finished 同样以 wanted 集合判定：total_wanted 为 0 时 libtorrent 认为
    // "想下的都下完了"。那是"还没选文件"而不是"下载完成"，这里统一按未完成
    // 处理，真正的完成由 is_seeding / wanted 全下完来判定。
    it.finished = st.is_finished && !it.awaiting_files;
    it.has_metadata = st.has_metadata;
    it.seeding = st.is_seeding && !it.awaiting_files;
    it.sequential = static_cast<bool>(st.flags & lt::torrent_flags::sequential_download);
    it.state = it.awaiting_files ? std::string("awaiting_files") : state_name(st.state);
    it.save_path = st.save_path;
    it.downloaded = st.total_download;
    it.uploaded = st.total_upload;
    it.ratio = st.all_time_download > 0
                   ? static_cast<double>(st.all_time_upload) /
                         static_cast<double>(st.all_time_download)
                   : 0.0;
    if (st.active_duration.count() > 0) it.active_time = st.active_duration.count();
    it.added_time = static_cast<std::int64_t>(st.added_time);
    if (st.state == lt::torrent_status::downloading && st.download_rate > 0 &&
        it.wanted_size > 0) {
        double remain = static_cast<double>(it.wanted_size) * (1.0 - it.progress);
        it.eta = static_cast<std::int64_t>(remain / st.download_rate);
    } else if (it.seeding) {
        it.eta = 0;
    } else {
        it.eta = -1;
    }
    if (st.errc) it.error = st.errc.message();
    return it;
}

std::vector<TorrentItem> TorrentSession::list() const {
    std::vector<TorrentItem> out;
    std::shared_lock<std::shared_mutex> lk(mutex_);
    for (const auto& kv : handles_) {
        lt::torrent_handle h = kv.second;
        if (!h.is_valid()) continue;
        out.push_back(make_item(kv.first, h.status()));
    }
    return out;
}

std::optional<TorrentItem> TorrentSession::status(const std::string& infohash) const {
    lt::torrent_handle h = find_handle(infohash);
    if (!h.is_valid()) return std::nullopt;
    return make_item(infohash, h.status());
}

std::vector<FileItem> TorrentSession::files(const std::string& infohash) const {
    std::vector<FileItem> out;
    lt::torrent_handle h = find_handle(infohash);
    if (!h.is_valid()) return out;
    auto ti_ptr = h.torrent_file();
    if (!ti_ptr) return out;
    const lt::file_storage& fs = ti_ptr->layout();
    std::vector<lt::download_priority_t> prios;
    try { prios = h.get_file_priorities(); } catch (...) {}
    std::vector<std::int64_t> progress;
    try { progress = h.file_progress(); } catch (...) {}
    for (int i = 0; i < fs.num_files(); ++i) {
        FileItem f;
        f.index = i;
        f.path = fs.file_path(lt::file_index_t(i));
        f.size = fs.file_size(lt::file_index_t(i));
        f.offset = fs.file_offset(lt::file_index_t(i));
        if (i < static_cast<int>(prios.size())) {
            f.priority = static_cast<int>(static_cast<std::uint8_t>(prios[static_cast<size_t>(i)]));
        }
        if (i < static_cast<int>(progress.size())) {
            f.downloaded = progress[static_cast<size_t>(i)];
        }
        out.push_back(std::move(f));
    }
    return out;
}

bool TorrentSession::pause(const std::string& infohash) {
    lt::torrent_handle h = find_handle(infohash);
    if (!h.is_valid()) return false;
    h.unset_flags(lt::torrent_flags::auto_managed);
    h.set_flags(lt::torrent_flags::paused);
    // 暂停状态要进续传数据，否则重启后任务会自己继续跑。
    try {
        pending_resume_saves_.fetch_add(1);
        h.save_resume_data(lt::torrent_handle::save_info_dict);
    } catch (...) { pending_resume_saves_.fetch_sub(1); }
    return true;
}

bool TorrentSession::resume(const std::string& infohash) {
    lt::torrent_handle h = find_handle(infohash);
    if (!h.is_valid()) return false;
    h.unset_flags(lt::torrent_flags::paused);
    h.set_flags(lt::torrent_flags::auto_managed);
    return true;
}

bool TorrentSession::remove(const std::string& infohash, bool delete_files) {
    lt::torrent_handle h = find_handle(infohash);
    if (!h.is_valid()) return false;
    lt::remove_flags_t flags{};
    if (delete_files) flags |= lt::session_handle::delete_files;
    session_->remove_torrent(h, flags);
    std::unique_lock<std::shared_mutex> lk(mutex_);
    handles_.erase(infohash);
    // 用户主动删除任务时一并清掉续传/缓存文件，否则下次添加会"复活"旧进度，
    // 且 resume 目录会无限增长。
    erase_persisted(infohash);
    return true;
}

void TorrentSession::pause_all() {
    std::vector<lt::torrent_handle> hs;
    {
        std::shared_lock<std::shared_mutex> lk(mutex_);
        for (auto& kv : handles_) hs.push_back(kv.second);
    }
    for (auto& h : hs) {
        if (!h.is_valid()) continue;
        h.unset_flags(lt::torrent_flags::auto_managed);
        h.set_flags(lt::torrent_flags::paused);
    }
}

void TorrentSession::resume_all() {
    std::vector<lt::torrent_handle> hs;
    {
        std::shared_lock<std::shared_mutex> lk(mutex_);
        for (auto& kv : handles_) hs.push_back(kv.second);
    }
    for (auto& h : hs) {
        if (!h.is_valid()) continue;
        h.unset_flags(lt::torrent_flags::paused);
        h.set_flags(lt::torrent_flags::auto_managed);
    }
}

bool TorrentSession::set_file_priorities(const std::string& infohash,
                                         const std::vector<int>& select_files) {
    lt::torrent_handle h = find_handle(infohash);
    if (!h.is_valid()) return false;
    if (!h.torrent_file()) {
        // Metadata not available yet: remember the choice and apply on arrival.
        std::lock_guard<std::mutex> lk(pending_mutex_);
        pending_priorities_[infohash] = select_files;
        return true;
    }
    apply_priorities_to_handle(h, select_files);
    return true;
}

bool TorrentSession::set_file_priorities_full(const std::string& infohash,
                                              const std::vector<int>& priorities) {
    lt::torrent_handle h = find_handle(infohash);
    if (!h.is_valid()) return false;
    if (!h.torrent_file()) {
        std::lock_guard<std::mutex> lk(pending_mutex_);
        pending_full_priorities_[infohash] = priorities;
        return true;
    }
    apply_full_priorities_to_handle(h, priorities);
    return true;
}

bool TorrentSession::set_sequential(const std::string& infohash, bool sequential) {
    lt::torrent_handle h = find_handle(infohash);
    if (!h.is_valid()) return false;
    if (!h.torrent_file()) {
        std::lock_guard<std::mutex> lk(pending_mutex_);
        pending_sequential_[infohash] = sequential;
        return true;
    }
    if (sequential) h.set_flags(lt::torrent_flags::sequential_download);
    else h.unset_flags(lt::torrent_flags::sequential_download);
    return true;
}

std::vector<TrackerItem> TorrentSession::trackers(const std::string& infohash) const {
    std::vector<TrackerItem> out;
    lt::torrent_handle h = find_handle(infohash);
    if (!h.is_valid()) return out;
    std::vector<lt::announce_entry> list;
    try { list = h.trackers(); } catch (...) { return out; }
    for (const auto& e : list) {
        TrackerItem t;
        t.url = e.url;
        t.verified = e.verified;
        t.fails = e.fail_limit;
        if (!e.endpoints.empty()) {
            const auto& ih = e.endpoints.front().info_hashes[lt::protocol_version::V1];
            t.fails = ih.fails;
            t.updating = ih.updating;
            t.message = ih.message;
            if (t.message.empty() && ih.last_error) t.message = ih.last_error.message();
            t.seeds = ih.scrape_complete;
            t.leechers = ih.scrape_incomplete;
        }
        out.push_back(std::move(t));
    }
    return out;
}

bool TorrentSession::add_tracker(const std::string& infohash, const std::string& url) {
    lt::torrent_handle h = find_handle(infohash);
    if (!h.is_valid() || url.empty()) return false;
    std::vector<lt::announce_entry> list;
    try { list = h.trackers(); } catch (...) {}
    for (const auto& e : list) {
        if (e.url == url) return true;
    }
    h.add_tracker(lt::announce_entry(url));
    try { h.force_reannounce(0, url); } catch (...) {}
    return true;
}

bool TorrentSession::remove_tracker(const std::string& infohash, const std::string& url) {
    lt::torrent_handle h = find_handle(infohash);
    if (!h.is_valid() || url.empty()) return false;
    std::vector<lt::announce_entry> list;
    try { list = h.trackers(); } catch (...) { return false; }
    std::vector<lt::announce_entry> kept;
    for (auto& e : list) {
        if (e.url != url) kept.push_back(e);
    }
    h.replace_trackers(kept);
    return true;
}

bool TorrentSession::reannounce(const std::string& infohash) {
    lt::torrent_handle h = find_handle(infohash);
    if (!h.is_valid()) return false;
    try {
        h.force_reannounce(0);
        h.force_dht_announce();
    } catch (...) {}
    return true;
}

std::vector<PeerItem> TorrentSession::peers(const std::string& infohash) const {
    std::vector<PeerItem> out;
    lt::torrent_handle h = find_handle(infohash);
    if (!h.is_valid()) return out;
    std::vector<lt::peer_info> list;
    try { h.get_peer_info(list); } catch (...) { return out; }
    for (const auto& p : list) {
        PeerItem it;
        it.ip = p.remote_endpoint().address().to_string();
        it.client = p.client;
        it.download_rate = p.down_speed;
        it.upload_rate = p.up_speed;
        it.progress = p.progress;
        it.seed = static_cast<bool>(p.flags & lt::peer_info::seed);
        it.incoming = static_cast<bool>(p.source & lt::peer_info::incoming);
        it.utp = static_cast<bool>(p.flags & lt::peer_info::utp_socket);
        out.push_back(std::move(it));
    }
    return out;
}

SessionStats TorrentSession::stats() const {
    SessionStats out;
    out.listen_port = listen_port_;
    out.listen_ok = listen_ok_.load();
    out.portmap_ok = portmap_ok_.load();
    out.dht_nodes = dht_nodes_.load();
    int incoming = 0;
    try {
        std::shared_lock<std::shared_mutex> lk(mutex_);
        out.num_torrents = static_cast<int>(handles_.size());
        for (const auto& kv : handles_) {
            lt::torrent_handle h = kv.second;
            if (!h.is_valid()) continue;
            lt::torrent_status st = h.status();
            out.download_rate += st.download_rate;
            out.upload_rate += st.upload_rate;
            out.total_download += st.total_download;
            out.total_upload += st.total_upload;
            out.num_peers += st.num_peers;
            std::vector<lt::peer_info> plist;
            try { h.get_peer_info(plist); } catch (...) {}
            for (const auto& p : plist) {
                if (p.source & lt::peer_info::incoming) ++incoming;
            }
        }
    } catch (...) {}
    out.incoming_connections = incoming;
    if (!out.listen_ok) {
        out.port_status = "closed";
    } else if (incoming > 0) {
        out.port_status = "open";
    } else if (out.portmap_ok) {
        out.port_status = "mapped";
    } else {
        out.port_status = "unknown";
    }
    out.nat_type = "unknown";
    return out;
}

SessionSettings TorrentSession::settings() const {
    std::lock_guard<std::mutex> lk(settings_mutex_);
    return settings_;
}

void TorrentSession::apply_settings(const SessionSettings& s) {
    SessionSettings normalized = s;
    normalized.download_rate_limit = s.download_rate_limit < 0 ? 0 : s.download_rate_limit;
    normalized.upload_rate_limit = s.upload_rate_limit < 0 ? 0 : s.upload_rate_limit;
    normalized.connections_limit = s.connections_limit <= 0 ? 600 : s.connections_limit;
    normalized.max_peers_per_torrent = std::clamp(s.max_peers_per_torrent, 4, 1000);
    normalized.max_uploads_per_torrent = std::clamp(s.max_uploads_per_torrent, 1, 100);
    normalized.active_downloads = std::clamp(s.active_downloads, 1, 100);
    normalized.active_seeds = std::clamp(s.active_seeds, 1, 100);
    normalized.active_limit = std::clamp(s.active_limit, 1, 200);
    normalized.encryption = std::clamp(s.encryption, 0, 2);
    {
        std::lock_guard<std::mutex> lk(settings_mutex_);
        settings_ = normalized;
    }
    if (session_) {
        lt::settings_pack pack = build_pack(normalized);
        session_->apply_settings(std::move(pack));
        std::vector<lt::torrent_handle> hs;
        {
            std::shared_lock<std::shared_mutex> lk(mutex_);
            for (auto& kv : handles_) hs.push_back(kv.second);
        }
        for (auto& h : hs) apply_per_torrent_limits(h);
    }
}

void TorrentSession::set_default_save_path(const std::string& dir) {
    if (dir.empty()) return;
    std::lock_guard<std::mutex> lk(settings_mutex_);
    save_root_ = dir;
    std::error_code ec;
    fs::create_directories(save_root_, ec);
}

std::string TorrentSession::default_save_path() const {
    std::lock_guard<std::mutex> lk(settings_mutex_);
    return save_root_;
}

std::int64_t TorrentSession::available_bytes_from(const std::string& infohash, int file_index,
                                                  std::int64_t file_offset,
                                                  std::int64_t max_len) const {
    auto rf = resolve_file(infohash, file_index);
    if (!rf || max_len <= 0 || file_offset >= rf->file_size) return 0;
    lt::torrent_handle h = find_handle(infohash);
    if (!h.is_valid()) return 0;
    if (file_offset < 0) file_offset = 0;
    std::int64_t cap = std::min<std::int64_t>(max_len, rf->file_size - file_offset);
    if (cap <= 0) return 0;
    std::int64_t torrent_pos = rf->torrent_offset + file_offset;
    int p = static_cast<int>(torrent_pos / rf->piece_length);
    int last = static_cast<int>((rf->torrent_offset + file_offset + cap - 1) / rf->piece_length);
    std::int64_t contiguous = 0;
    for (; p <= last; ++p) {
        if (!h.have_piece(lt::piece_index_t(p))) break;
        std::int64_t piece_end = static_cast<std::int64_t>(p + 1) * rf->piece_length;
        std::int64_t rel_end = piece_end - rf->torrent_offset - file_offset;
        contiguous = std::min<std::int64_t>(cap, std::max<std::int64_t>(contiguous, rel_end));
    }
    if (contiguous <= 0) return 0;
    return std::min<std::int64_t>(contiguous, cap);
}

std::optional<TorrentSession::ResolvedFile>
TorrentSession::resolve_file(const std::string& infohash, int file_index) const {
    lt::torrent_handle h = find_handle(infohash);
    if (!h.is_valid()) return std::nullopt;
    auto ti_ptr = h.torrent_file();
    if (!ti_ptr) return std::nullopt;
    const lt::file_storage& fs = ti_ptr->layout();
    if (file_index < 0 || file_index >= fs.num_files()) return std::nullopt;

    ResolvedFile r;
    r.disk_path = fs.file_path(lt::file_index_t(file_index), save_root_);
    r.file_size = fs.file_size(lt::file_index_t(file_index));
    r.torrent_offset = fs.file_offset(lt::file_index_t(file_index));
    r.piece_length = ti_ptr->piece_length();
    if (r.piece_length <= 0) return std::nullopt;
    r.first_piece = static_cast<int>(r.torrent_offset / r.piece_length);
    r.last_piece = static_cast<int>((r.torrent_offset + r.file_size - 1) / r.piece_length);
    return r;
}

bool TorrentSession::range_available(const std::string& infohash, int file_index,
                                     std::int64_t file_offset, std::int64_t length) const {
    auto rf = resolve_file(infohash, file_index);
    if (!rf || length <= 0) return false;
    lt::torrent_handle h = find_handle(infohash);
    if (!h.is_valid()) return false;

    std::int64_t torrent_begin = rf->torrent_offset + file_offset;
    std::int64_t torrent_end = torrent_begin + length;
    int first = static_cast<int>(torrent_begin / rf->piece_length);
    int last = static_cast<int>((torrent_end - 1) / rf->piece_length);
    for (int p = first; p <= last; ++p) {
        if (!h.have_piece(lt::piece_index_t(p))) return false;
    }
    return true;
}

void TorrentSession::update_stream_window(const std::string& infohash, int file_index,
                                          std::int64_t playhead_byte) {
    auto rf = resolve_file(infohash, file_index);
    if (!rf) return;
    lt::torrent_handle h = find_handle(infohash);
    if (!h.is_valid()) return;

    // 播放窗口：首段必须最快出来（播放器等首包超时很短），后续逐步放宽。
    // 旧的实现给 48MB 窗口内所有 piece 同一个 60s deadline，libtorrent 会
    // 把它们当成同一优先级的"紧急"块，随机散落在整段区间里，首包反而慢。
    constexpr std::int64_t kReadahead = 96LL * 1024 * 1024;
    constexpr std::int64_t kUrgent = 2LL * 1024 * 1024;
    constexpr std::int64_t kTailReserve = 8LL * 1024 * 1024;

    std::int64_t torrent_head = rf->torrent_offset + playhead_byte;
    std::int64_t file_end = rf->torrent_offset + rf->file_size;
    std::int64_t window_begin = std::max<std::int64_t>(rf->torrent_offset, torrent_head);
    std::int64_t window_end = std::min<std::int64_t>(file_end, torrent_head + kReadahead);

    int first = static_cast<int>(window_begin / rf->piece_length);
    int last = static_cast<int>((window_end - 1) / rf->piece_length);
    int urgent_last = static_cast<int>(
        std::min<std::int64_t>(window_end - 1, torrent_head + kUrgent) / rf->piece_length);

    for (int p = first; p <= last; ++p) {
        if (h.have_piece(lt::piece_index_t(p))) continue;
        // 播放头附近（前 2MB）：100ms 内必须就绪；之后按距离线性放宽到 30s。
        int deadline_ms;
        if (p <= urgent_last) {
            deadline_ms = 100;
        } else {
            std::int64_t dist = static_cast<std::int64_t>(p - urgent_last) * rf->piece_length;
            int extra = static_cast<int>(std::min<std::int64_t>(30000, dist / 4096));
            deadline_ms = 500 + extra;
        }
        h.set_piece_deadline(lt::piece_index_t(p), deadline_ms,
                             lt::torrent_handle::alert_when_available);
    }

    std::int64_t tail_begin = std::max<std::int64_t>(
        file_end - kTailReserve, rf->torrent_offset);
    int tail_first = static_cast<int>(tail_begin / rf->piece_length);
    for (int p = tail_first; p <= rf->last_piece; ++p) {
        if (h.have_piece(lt::piece_index_t(p))) continue;
        h.set_piece_deadline(lt::piece_index_t(p), 120000,
                             lt::torrent_handle::alert_when_available);
    }

    {
        std::lock_guard<std::mutex> lk(window_mutex_);
        StreamWindow& w = windows_[infohash];
        w.file_index = file_index;
        w.playhead_byte = playhead_byte;
        w.start_byte = window_begin;
        w.end_byte = window_end;
        w.updated_at_ms = now_ms();
    }
}

bool TorrentSession::prepare_playback(const std::string& infohash, int file_index,
                                      std::int64_t offset) {
    lt::torrent_handle h = find_handle(infohash);
    if (!h.is_valid()) return false;
    auto ti_ptr = h.torrent_file();
    if (!ti_ptr) return false;
    if (file_index < 0 || file_index >= ti_ptr->layout().num_files()) return false;

    bool fresh = true;
    {
        std::lock_guard<std::mutex> lk(window_mutex_);
        auto it = windows_.find(infohash);
        if (it != windows_.end() && it->second.file_index == file_index &&
            now_ms() - it->second.updated_at_ms < 5000) {
            fresh = false;
        }
    }

    try {
        // 播放优先：目标文件最高优先级；不强制把其它文件清零，避免打断用户
        // 已选文件的下载，libtorrent 会优先给高优先级文件分配带宽与 peer。
        h.file_priority(lt::file_index_t(file_index), lt::download_priority_t(7));
        h.set_flags(lt::torrent_flags::sequential_download);
        // 任务必须真正处于活跃状态：metadata_only 添加时去掉了 auto_managed，
        // 只靠 set_file_priorities 不会启动下载队列 → 播放必然失败。
        // 这里直接解除暂停并去掉 auto_managed（强制活跃），不能用 resume() 的
        // auto_managed：队列槽位满时会被重新排队，播放仍然拿不到数据。
        h.unset_flags(lt::torrent_flags::paused);
        h.unset_flags(lt::torrent_flags::auto_managed);
        update_stream_window(infohash, file_index, offset);
        if (fresh) {
            // 只在首次为该文件准备播放时催通告，Range 续传不能反复 reannounce。
            try { h.force_dht_announce(); } catch (...) {}
            try { h.force_reannounce(0); } catch (...) {}
        }
        return true;
    } catch (...) {
        return false;
    }
}

std::string TorrentSession::dht_nodes_json() const {
    return "[]"; // DHT bootstrap state persistence is optional; omitted.
}

// ---------------------------------------------------------------------------
// Web seed (BEP-19) / aria2 补源支持
// ---------------------------------------------------------------------------

static std::string base64_encode(const char* data, size_t len) {
    static const char* tbl =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    out.reserve(((len + 2) / 3) * 4);
    size_t i = 0;
    while (i + 2 < len) {
        unsigned n = (static_cast<unsigned char>(data[i]) << 16) |
                     (static_cast<unsigned char>(data[i + 1]) << 8) |
                     static_cast<unsigned char>(data[i + 2]);
        out.push_back(tbl[(n >> 18) & 63]);
        out.push_back(tbl[(n >> 12) & 63]);
        out.push_back(tbl[(n >> 6) & 63]);
        out.push_back(tbl[n & 63]);
        i += 3;
    }
    if (i + 1 == len) {
        unsigned n = static_cast<unsigned char>(data[i]) << 16;
        out.push_back(tbl[(n >> 18) & 63]);
        out.push_back(tbl[(n >> 12) & 63]);
        out.push_back('=');
        out.push_back('=');
    } else if (i + 2 == len) {
        unsigned n = (static_cast<unsigned char>(data[i]) << 16) |
                     (static_cast<unsigned char>(data[i + 1]) << 8);
        out.push_back(tbl[(n >> 18) & 63]);
        out.push_back(tbl[(n >> 12) & 63]);
        out.push_back(tbl[(n >> 6) & 63]);
        out.push_back('=');
    }
    return out;
}

bool TorrentSession::add_url_seed(const std::string& infohash, const std::string& url) {
    if (url.empty()) return false;
    lt::torrent_handle h = find_handle(infohash);
    if (!h.is_valid()) return false;
    try {
        h.add_url_seed(url);
        return true;
    } catch (...) {
        return false;
    }
}

bool TorrentSession::remove_url_seed(const std::string& infohash, const std::string& url) {
    if (url.empty()) return false;
    lt::torrent_handle h = find_handle(infohash);
    if (!h.is_valid()) return false;
    try {
        h.remove_url_seed(url);
        return true;
    } catch (...) {
        return false;
    }
}

std::vector<std::string> TorrentSession::url_seeds(const std::string& infohash) const {
    std::vector<std::string> out;
    lt::torrent_handle h = find_handle(infohash);
    if (!h.is_valid()) return out;
    try {
        auto seeds = h.url_seeds();
        for (auto const& s : seeds) out.push_back(s);
    } catch (...) {}
    return out;
}

std::string TorrentSession::torrent_bencode_b64(const std::string& infohash) const {
    lt::torrent_handle h = find_handle(infohash);
    if (!h.is_valid()) return "";
    auto ti = h.torrent_file();
    if (!ti) return "";
    try {
        lt::add_torrent_params atp;
        atp.ti = ti;
        std::vector<char> buf =
            lt::write_torrent_file_buf(atp, lt::write_flags::allow_missing_piece_layer);
        if (buf.empty()) return "";
        return base64_encode(buf.data(), buf.size());
    } catch (...) {
        return "";
    }
}

void TorrentSession::set_aria2_complete_files(const std::string& infohash,
                                              const std::vector<int>& indices) {
    std::lock_guard<std::mutex> lk(aria2_mutex_);
    if (indices.empty()) {
        aria2_complete_.erase(infohash);
    } else {
        aria2_complete_[infohash] = indices;
    }
}

std::vector<int> TorrentSession::aria2_complete_files(const std::string& infohash) const {
    std::lock_guard<std::mutex> lk(aria2_mutex_);
    auto it = aria2_complete_.find(infohash);
    return it == aria2_complete_.end() ? std::vector<int>{} : it->second;
}

bool TorrentSession::is_aria2_file_complete(const std::string& infohash,
                                            int file_index) const {
    std::lock_guard<std::mutex> lk(aria2_mutex_);
    auto it = aria2_complete_.find(infohash);
    if (it == aria2_complete_.end()) return false;
    for (int v : it->second) {
        if (v == file_index) return true;
    }
    return false;
}

int TorrentSession::file_index_by_relative_path(const std::string& infohash,
                                                const std::string& rel_path) const {
    lt::torrent_handle h = find_handle(infohash);
    if (!h.is_valid()) return -1;
    auto ti = h.torrent_file();
    if (!ti) return -1;
    const lt::file_storage& fs = ti->layout();
    std::string needle = rel_path;
    // 统一分隔符，去掉可能的前导 '/'。
    for (char& c : needle) { if (c == '\\') c = '/'; }
    while (!needle.empty() && needle.front() == '/') needle.erase(needle.begin());
    for (int i = 0; i < fs.num_files(); ++i) {
        std::string internal = fs.file_path(lt::file_index_t(i));
        for (char& c : internal) { if (c == '\\') c = '/'; }
        if (internal == needle) return i;
    }
    return -1;
}

std::optional<TorrentSession::Aria2File> TorrentSession::resolve_aria2_file(
    const std::string& infohash, const std::string& rel_path,
    const std::string& aria2_root) const {
    if (aria2_root.empty()) return std::nullopt;
    int idx = file_index_by_relative_path(infohash, rel_path);
    if (idx < 0) return std::nullopt;
    lt::torrent_handle h = find_handle(infohash);
    if (!h.is_valid()) return std::nullopt;
    auto ti = h.torrent_file();
    if (!ti) return std::nullopt;
    const lt::file_storage& fs = ti->layout();
    // aria2 每个任务的下载目录是 <aria2_root>/<infohash>，其内部布局与种子一致。
    std::string task_dir = (fs::u8path(aria2_root) / infohash).string();
    Aria2File out;
    out.disk_path = fs.file_path(lt::file_index_t(idx), task_dir);
    out.declared_size = fs.file_size(lt::file_index_t(idx));
    return out;
}

} // namespace nascab
