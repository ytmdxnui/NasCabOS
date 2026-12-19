#pragma once

#include <libtorrent/session.hpp>
#include <libtorrent/torrent_handle.hpp>
#include <libtorrent/sha1_hash.hpp>
#include <libtorrent/alert.hpp>

#include <atomic>
#include <cstdint>
#include <memory>
#include <mutex>
#include <optional>
#include <shared_mutex>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

namespace nascab {

struct TorrentItem {
    std::string infohash;
    std::string name;
    std::int64_t total_size = 0;
    std::int64_t wanted_size = 0;     // bytes the user actually asked for
    double progress = 0.0;
    double download_rate = 0.0;
    double upload_rate = 0.0;
    int num_peers = 0;
    int num_seeds = 0;
    int num_connections = 0;
    bool paused = false;
    bool finished = false;
    bool has_metadata = false;
    bool seeding = false;
    bool sequential = false;
    // 元数据已就绪但用户还没选任何文件（例如磁力以 metadata_only 添加后停在选片
    // 界面）。此时 libtorrent 的 total_wanted 为 0，库自身会报 progress=1 且
    // is_finished=true —— 这里显式标记出来，避免界面把"还没开始"显示成"已完成"。
    bool awaiting_files = false;
    std::string state;
    std::string error;
    std::string save_path;
    std::int64_t downloaded = 0;      // total bytes (incl. protocol)
    std::int64_t uploaded = 0;
    double ratio = 0.0;              // all_time_upload / all_time_download
    std::int64_t eta = -1;           // seconds, -1 unknown
    std::int64_t active_time = 0;    // seconds
    std::int64_t added_time = 0;     // unix seconds
};

struct FileItem {
    int index = 0;
    std::string path;
    std::int64_t size = 0;
    std::int64_t offset = 0;   // byte offset within the torrent
    int priority = 4;          // libtorrent download_priority_t (0 = skip)
    std::int64_t downloaded = 0; // bytes downloaded for this file
};

struct TrackerItem {
    std::string url;
    bool verified = false;
    int fails = 0;
    bool updating = false;
    std::string message;
    int seeds = -1;      // scrape complete, -1 unknown
    int leechers = -1;   // scrape incomplete, -1 unknown
};

struct PeerItem {
    std::string ip;
    std::string client;
    double download_rate = 0.0;
    double upload_rate = 0.0;
    double progress = 0.0;
    bool seed = false;
    bool incoming = false;
    bool utp = false;
};

struct SessionStats {
    int dht_nodes = 0;
    double download_rate = 0.0;
    double upload_rate = 0.0;
    std::int64_t total_download = 0;
    std::int64_t total_upload = 0;
    int num_torrents = 0;
    int num_peers = 0;
    int incoming_connections = 0;
    int listen_port = 0;
    bool listen_ok = false;
    bool portmap_ok = false;
    bool has_incoming_connections = false;
    std::string port_status = "unknown"; // open | mapped | unknown | closed
    std::string nat_type = "unknown";
};

struct SessionSettings {
    int download_rate_limit = 0;   // bytes/s, 0 = unlimited
    int upload_rate_limit = 0;     // bytes/s, 0 = unlimited
    int connections_limit = 600;
    int max_peers_per_torrent = 200;
    int max_uploads_per_torrent = 20;
    int active_downloads = 10;
    int active_seeds = 10;
    int active_limit = 20;
    bool enable_dht = true;
    bool enable_lsd = true;
    bool enable_upnp = true;
    bool enable_natpmp = true;
    int encryption = 1;            // 0 disabled, 1 auto, 2 forced
    bool auto_start = true;
    bool sequential_default = false;
};

struct AddResult {
    bool ok = false;
    std::string infohash;
    std::string name;
    std::string error;
    std::vector<FileItem> files;
};

// Streaming priority window: pieces from playback head + readahead get deadlines.
struct StreamWindow {
    std::int64_t file_index = 0;
    std::int64_t start_byte = 0;
    std::int64_t end_byte = 0;
    std::int64_t playhead_byte = 0;
    std::int64_t updated_at_ms = 0;
};

class TorrentSession {
public:
    explicit TorrentSession(std::string save_root, int listen_port,
                             std::string state_dir = "");
    ~TorrentSession();

    TorrentSession(const TorrentSession&) = delete;
    TorrentSession& operator=(const TorrentSession&) = delete;

    void start();
    void stop();

    // source: magnet uri, .torrent base64, or http(s) URL to a .torrent
    // metadata_only=true: 不暂停、但把所有文件设为 dont_download——只拉取元数据
    // （磁力取元数据需要连 peer/tracker，所以不能靠 paused；取到元数据后用户再
    //  通过 set_file_priorities 选择要下载的文件，实现"先选文件后下载"）。
    AddResult add(const std::string& source_b64_or_uri,
                  bool is_base64,
                  const std::vector<int>& select_files,
                  bool paused,
                  const std::string& save_path = "",
                  bool sequential = false,
                  bool metadata_only = false);

    std::vector<TorrentItem> list() const;
    std::optional<TorrentItem> status(const std::string& infohash) const;
    std::vector<FileItem> files(const std::string& infohash) const;

    bool pause(const std::string& infohash);
    bool resume(const std::string& infohash);
    bool remove(const std::string& infohash, bool delete_files);

    void pause_all();
    void resume_all();

    // Select which files to download (indices to keep; empty = 不过滤，即全部下载)。
    bool set_file_priorities(const std::string& infohash, const std::vector<int>& select_files);
    // Per-file priorities (0 skip, 1 low, 4 normal, 7 high).
    bool set_file_priorities_full(const std::string& infohash, const std::vector<int>& priorities);
    bool set_sequential(const std::string& infohash, bool sequential);

    std::vector<TrackerItem> trackers(const std::string& infohash) const;
    bool add_tracker(const std::string& infohash, const std::string& url);
    bool remove_tracker(const std::string& infohash, const std::string& url);
    bool reannounce(const std::string& infohash);

    std::vector<PeerItem> peers(const std::string& infohash) const;

    SessionStats stats() const;

    SessionSettings settings() const;
    void apply_settings(const SessionSettings& s);
    void set_default_save_path(const std::string& dir);
    std::string default_save_path() const;

    // Resolve infohash + file index to the on-disk path and layout.
    struct ResolvedFile {
        std::string disk_path;
        std::int64_t file_size = 0;
        std::int64_t torrent_offset = 0;   // file's first byte offset in the torrent
        int piece_length = 0;
        int first_piece = 0;
        int last_piece = 0;
    };
    std::optional<ResolvedFile> resolve_file(const std::string& infohash, int file_index) const;

    // Is the byte range [offset, offset+len) fully downloaded & verified?
    bool range_available(const std::string& infohash, int file_index,
                         std::int64_t file_offset, std::int64_t length) const;

    // Bytes available contiguously from file_offset (0 if the piece at
    // file_offset isn't downloaded yet), capped at max_len.
    std::int64_t available_bytes_from(const std::string& infohash, int file_index,
                                      std::int64_t file_offset, std::int64_t max_len) const;

    // Update the streaming priority window for a playing file. Called on each
    // Range request from the player so the engine keeps the playhead + readahead
    // pieces at the front of the request queues.
    void update_stream_window(const std::string& infohash, int file_index,
                              std::int64_t playhead_byte);

    // 播放优先：把目标文件提到最高优先级、恢复 auto_managed + 去暂停、开启
    // 顺序下载并预取播放头附近的首段数据。返回 false 表示任务/文件不存在。
    bool prepare_playback(const std::string& infohash, int file_index,
                          std::int64_t offset);

    // persist / restore DHT nodes for warm restart
    std::string dht_nodes_json() const;

    // ---- Web seed (BEP-19 URL seed) 管理 ----
    // 把 aria2 的本地 HTTP 地址作为补源注入 / 摘除。libtorrent 2.x 只有
    // add_url_seed（没有 add_web_seed），多文件基址需以 '/' 结尾。
    bool add_url_seed(const std::string& infohash, const std::string& url);
    bool remove_url_seed(const std::string& infohash, const std::string& url);
    std::vector<std::string> url_seeds(const std::string& infohash) const;

    // 把已拿到元数据的任务重新 bencode 成 .torrent 文件并 base64 编码，
    // 供 aria2 addTorrent 直接使用（避免 aria2 再走一遍 DHT 取元数据）。
    // 失败返回空串。
    std::string torrent_bencode_b64(const std::string& infohash) const;

    // 声明某任务哪些文件已经「整文件下载完成」。只有落在集合里的文件，
    // aria2file 静态路由才会对外提供数据（其余一律 404），避免把未完成/
    // 稀疏文件里的 0 字节喂给 libtorrent 造成 piece 校验失败。
    void set_aria2_complete_files(const std::string& infohash, const std::vector<int>& indices);
    std::vector<int> aria2_complete_files(const std::string& infohash) const;
    bool is_aria2_file_complete(const std::string& infohash, int file_index) const;

    // 按种子内相对路径查文件下标（找不到返回 -1）。path 形如 "MyMovie/a.mkv"
    // （多文件含根名）或 "a.mkv"（单文件）。
    int file_index_by_relative_path(const std::string& infohash,
                                    const std::string& rel_path) const;

    // 指定文件在本机 aria2 目录下的落地路径与种子声明大小。
    struct Aria2File {
        std::string disk_path;
        std::int64_t declared_size = 0;
    };
    std::optional<Aria2File> resolve_aria2_file(const std::string& infohash,
                                                const std::string& rel_path,
                                                const std::string& aria2_root) const;

private:
    void alert_loop();
    void save_dht_state();
    // 元数据缓存 + 续传持久化。侧车重启后任务不丢、进度不用重新校验；
    // 同一磁力再次添加时直接读本地 .torrent，跳过 DHT/peer 取元数据环节。
    void restore_resume_data();
    void request_save_resume_data();
    void save_resume_data_blocking(int timeout_ms);
    void write_resume_files(lt::add_torrent_params const& atp);
    void handle_resume_alert(lt::alert* a);
    void erase_persisted(const std::string& infohash);
    std::string resume_path(const std::string& infohash) const;
    std::string torrent_path(const std::string& infohash) const;
    bool read_resume(const std::string& infohash, lt::add_torrent_params& out) const;
    void apply_priorities_to_handle(lt::torrent_handle h, const std::vector<int>& select_files) const;
    void apply_full_priorities_to_handle(lt::torrent_handle h, const std::vector<int>& priorities) const;
    void apply_per_torrent_limits(lt::torrent_handle h) const;
    static TorrentItem make_item(const std::string& infohash, lt::torrent_status const& st);

    lt::torrent_handle find_handle(const std::string& infohash) const;
    static std::string hex(const lt::sha1_hash& h);
    lt::settings_pack build_pack(const SessionSettings& s) const;

    mutable std::mutex settings_mutex_;
    SessionSettings settings_;
    std::string save_root_;
    // 持久化 DHT 路由表：侧车重启后可直接热启动，避免每次从 0 节点冷启动（冷启动时
    // 默认 bootstrap 节点在部分网络被墙，磁力取元数据可能要等数分钟）。
    std::string dht_state_path_;
    // 续传/元数据缓存目录（<save_root 的父目录>/resume）：每条任务一个 .resume
    // 和一个 .torrent，重启后据此恢复任务与免校验续传。
    std::string resume_dir_;
    // 状态目录（由 --state-dir 传入）：DHT 路由表、.resume/.torrent 续传文件都放
    // 在这里；不传时退回 save_root 的父目录（保持旧的单目录行为）。
    std::string state_dir_;
    // 正在等待 save_resume_data_alert 的请求数（退出时等它们落盘完再销毁 session）。
    std::atomic<int> pending_resume_saves_{0};
    int listen_port_;
    std::unordered_map<std::string, std::vector<int>> pending_priorities_;
    std::unordered_map<std::string, std::vector<int>> pending_full_priorities_;
    std::unordered_map<std::string, bool> pending_sequential_;
    mutable std::mutex pending_mutex_;
    std::unique_ptr<lt::session> session_;
    std::atomic<bool> running_{false};
    std::thread alert_thread_;

    mutable std::shared_mutex mutex_;
    std::unordered_map<std::string, lt::torrent_handle> handles_;

    std::mutex window_mutex_;
    std::unordered_map<std::string, StreamWindow> windows_;

    // 每任务「已整文件完成」的文件下标集合（aria2 补源门控用）。
    mutable std::mutex aria2_mutex_;
    std::unordered_map<std::string, std::vector<int>> aria2_complete_;

    // Observability gathered from alerts for the status bar / diagnostics.
    std::atomic<bool> listen_ok_{false};
    std::atomic<bool> portmap_ok_{false};
    std::atomic<int> portmap_errors_{0};
    std::atomic<int> listen_error_{0};
    std::atomic<int> dht_nodes_{0};
};

} // namespace nascab
