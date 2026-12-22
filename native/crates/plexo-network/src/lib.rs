use std::{
    io,
    net::{IpAddr, SocketAddr, TcpStream as StdTcpStream},
    time::Duration,
};

use serde::{Deserialize, Serialize};
use socket2::{Domain, Protocol, SockAddr, Socket, Type};
use thiserror::Error;
use tokio::net::TcpStream;

/// The DNS lookup needed before a socket can be bound still runs through the operating
/// system's resolver. The TCP connection itself is pinned to the selected adapter; this
/// limitation is reported rather than hidden.
pub const DNS_INTERFACE_PINNING_SUPPORTED: bool = false;

/// Stable categories used at the native boundary. No default-route retry is implied by any error.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum NetworkErrorCode {
    BindingUnavailable,
    InterfaceGone,
    InvalidInterface,
    NoCompatibleRoute,
    ProxyRouteFailed,
    DnsFailed,
    ConnectFailed,
    ConnectTimeout,
}

impl NetworkErrorCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::BindingUnavailable => "ERR_INTERFACE_BINDING_UNAVAILABLE",
            Self::InterfaceGone => "ERR_INTERFACE_GONE",
            Self::InvalidInterface => "ERR_INVALID_INTERFACE",
            Self::NoCompatibleRoute => "ERR_NO_COMPATIBLE_ROUTE",
            Self::ProxyRouteFailed => "ERR_PROXY_ROUTE_FAILED",
            Self::DnsFailed => "ERR_DNS_RESOLUTION_FAILED",
            Self::ConnectFailed => "ERR_NETWORK_CONNECT_FAILED",
            Self::ConnectTimeout => "ERR_CONNECT_TIMEOUT",
        }
    }
}

impl std::fmt::Display for NetworkErrorCode {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.as_str())
    }
}

#[derive(Debug, Error)]
#[error("{code}: {detail}")]
pub struct NetworkError {
    pub code: NetworkErrorCode,
    pub detail: String,
}

impl NetworkError {
    pub fn new(code: NetworkErrorCode, detail: impl Into<String>) -> Self {
        Self {
            code,
            detail: detail.into(),
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NetworkIdentity {
    pub id: String,
    pub device_name: String,
    pub interface_index: Option<u32>,
    pub local_address: String,
    pub family: IpFamily,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum IpFamily {
    V4,
    V6,
}

impl IpFamily {
    pub fn of(address: &IpAddr) -> Self {
        match address {
            IpAddr::V4(_) => Self::V4,
            IpAddr::V6(_) => Self::V6,
        }
    }
}

#[derive(Clone, Debug)]
pub struct ConnectOptions {
    /// OS adapter name (Linux interface name, Windows interface alias).
    pub interface: Option<String>,
    /// Optional source address to bind before connecting.
    pub local_address: Option<IpAddr>,
    /// Restrict DNS results to this family.
    pub family: Option<IpFamily>,
    pub timeout: Duration,
}

impl Default for ConnectOptions {
    fn default() -> Self {
        Self {
            interface: None,
            local_address: None,
            family: None,
            timeout: Duration::from_secs(15),
        }
    }
}

/// Validates an adapter name before it is passed to the OS. Empty names, embedded NULs and
/// overlong names are rejected instead of being interpreted as "default interface".
pub fn validate_interface_name(device: &str) -> Result<(), NetworkError> {
    if device.trim().is_empty() || device.len() > 255 || device.as_bytes().contains(&0) {
        return Err(NetworkError::new(
            NetworkErrorCode::InvalidInterface,
            format!("adapter name {device:?} is not valid"),
        ));
    }
    Ok(())
}

/// Resolves a host to candidate socket addresses. IP literals bypass DNS entirely.
pub async fn resolve_host(
    host: &str,
    port: u16,
    family: Option<IpFamily>,
    timeout: Duration,
) -> Result<Vec<SocketAddr>, NetworkError> {
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    let addresses = if let Ok(ip) = bare.parse::<IpAddr>() {
        vec![SocketAddr::new(ip, port)]
    } else {
        let lookup = tokio::time::timeout(timeout, tokio::net::lookup_host((bare, port)))
            .await
            .map_err(|_| {
                NetworkError::new(
                    NetworkErrorCode::DnsFailed,
                    format!("DNS lookup for {bare} timed out"),
                )
            })?
            .map_err(|error| {
                NetworkError::new(
                    NetworkErrorCode::DnsFailed,
                    format!("DNS lookup for {bare} failed: {error}"),
                )
            })?;
        lookup.collect::<Vec<_>>()
    };
    let filtered: Vec<SocketAddr> = addresses
        .into_iter()
        .filter(|address| match family {
            None => true,
            Some(IpFamily::V4) => address.is_ipv4(),
            Some(IpFamily::V6) => address.is_ipv6(),
        })
        .collect();
    if filtered.is_empty() {
        return Err(NetworkError::new(
            NetworkErrorCode::NoCompatibleRoute,
            format!("no address for {bare} matches the selected address family"),
        ));
    }
    Ok(filtered)
}

/// Connects a TCP socket to `remote`, pinned to `options.interface` when one is given.
///
/// Loopback destinations are intentionally exempt from adapter pinning (the packet never
/// leaves the host, matching the TypeScript route implementation). Any non-loopback target
/// with a selected interface either binds that exact adapter or fails closed; it never falls
/// back to the default route.
pub async fn connect_bound(
    remote: SocketAddr,
    options: &ConnectOptions,
) -> Result<TcpStream, NetworkError> {
    let loopback = remote.ip().is_loopback();
    if let Some(device) = options.interface.as_deref() {
        validate_interface_name(device)?;
    }
    // Loopback destinations (such as a local proxy on 127.0.0.1 / ::1) never leave the host.
    // On Windows (or when address families differ), binding a non-loopback LAN source address
    // before connecting to loopback fails (WSAEADDRNOTAVAIL / family mismatch). On Linux, a
    // same-family local LAN address can bind when connecting to loopback (used by multi-network
    // loopback tests to distinguish source adapters); if that bind fails for a non-loopback
    // address, fall back to an unbound loopback socket instead of failing the local hop.
    let family_matches = |local: &IpAddr| IpFamily::of(local) == IpFamily::of(&remote.ip());
    let bind_local = options.local_address.filter(|local| {
        if !loopback {
            return true;
        }
        if !family_matches(local) {
            return false;
        }
        #[cfg(windows)]
        {
            local.is_loopback()
        }
        #[cfg(not(windows))]
        {
            true
        }
    });
    if let Some(local) = bind_local {
        if IpFamily::of(&local) != IpFamily::of(&remote.ip()) {
            return Err(NetworkError::new(
                NetworkErrorCode::NoCompatibleRoute,
                format!(
                    "source {local} and destination {} use different address families",
                    remote.ip()
                ),
            ));
        }
        if let Some(family) = options.family
            && family != IpFamily::of(&local)
        {
            return Err(NetworkError::new(
                NetworkErrorCode::NoCompatibleRoute,
                "source address does not match the selected family",
            ));
        }
    }
    let domain = if remote.is_ipv4() {
        Domain::IPV4
    } else {
        Domain::IPV6
    };
    let socket = Socket::new(domain, Type::STREAM, Some(Protocol::TCP)).map_err(|error| {
        NetworkError::new(
            NetworkErrorCode::ConnectFailed,
            format!("socket creation failed: {error}"),
        )
    })?;
    let _ = socket.set_tcp_nodelay(true);
    socket.set_nonblocking(true).map_err(|error| {
        NetworkError::new(
            NetworkErrorCode::ConnectFailed,
            format!("could not set nonblocking mode: {error}"),
        )
    })?;

    if let Some(device) = options.interface.as_deref()
        && !loopback
    {
        bind_socket_to_device(
            &socket,
            device,
            options.family.unwrap_or(IpFamily::of(&remote.ip())),
        )?;
    }
    if let Some(local) = bind_local {
        let bind_addr = SockAddr::from(SocketAddr::new(local, 0));
        if let Err(error) = socket.bind(&bind_addr) {
            if !(loopback && !local.is_loopback()) {
                return Err(NetworkError::new(
                    NetworkErrorCode::ConnectFailed,
                    format!("could not bind source address {local}: {error}"),
                ));
            }
        }
    }

    let target = SockAddr::from(remote);
    match socket.connect(&target) {
        Ok(()) => {}
        Err(error) if is_in_progress(&error) => {}
        Err(error) => {
            return Err(NetworkError::new(
                NetworkErrorCode::ConnectFailed,
                format!("could not connect to {remote}: {error}"),
            ));
        }
    }
    let std_stream: StdTcpStream = socket.into();
    let stream = TcpStream::from_std(std_stream).map_err(|error| {
        NetworkError::new(
            NetworkErrorCode::ConnectFailed,
            format!("could not adopt connected socket: {error}"),
        )
    })?;
    let ready = tokio::time::timeout(options.timeout, stream.writable())
        .await
        .map_err(|_| {
            NetworkError::new(
                NetworkErrorCode::ConnectTimeout,
                format!("connection to {remote} timed out"),
            )
        })?;
    ready.map_err(|error| {
        NetworkError::new(
            NetworkErrorCode::ConnectFailed,
            format!("connection to {remote} failed: {error}"),
        )
    })?;
    if let Some(error) = stream.take_error().map_err(|error| {
        NetworkError::new(
            NetworkErrorCode::ConnectFailed,
            format!("could not inspect connection to {remote}: {error}"),
        )
    })? {
        return Err(NetworkError::new(
            NetworkErrorCode::ConnectFailed,
            format!("connection to {remote} failed: {error}"),
        ));
    }
    if stream.peer_addr().is_err() {
        return Err(NetworkError::new(
            NetworkErrorCode::ConnectFailed,
            format!("connection to {remote} was not established"),
        ));
    }
    Ok(stream)
}

fn is_in_progress(error: &io::Error) -> bool {
    if error.kind() == io::ErrorKind::WouldBlock {
        return true;
    }
    matches!(
        error.raw_os_error(),
        Some(115) | Some(10035) | Some(10036) | Some(36)
    )
}

#[cfg(target_os = "linux")]
fn bind_socket_to_device(
    socket: &Socket,
    device: &str,
    _family: IpFamily,
) -> Result<(), NetworkError> {
    // SO_BINDTODEVICE checks CAP_NET_RAW before looking the device up on unprivileged sockets,
    // so an unknown adapter would otherwise be misreported as "binding unavailable". Resolve
    // the name first (if_nametoindex needs no privileges) to keep the stable error categories.
    let name = std::ffi::CString::new(device).map_err(|_| {
        NetworkError::new(
            NetworkErrorCode::InvalidInterface,
            format!("adapter name {device:?} is not valid"),
        )
    })?;
    // SAFETY: `name` is a valid NUL-terminated C string.
    if unsafe { libc::if_nametoindex(name.as_ptr()) } == 0 {
        return Err(NetworkError::new(
            NetworkErrorCode::InvalidInterface,
            format!("adapter {device} does not exist"),
        ));
    }
    socket
        .bind_device(Some(device.as_bytes()))
        .map_err(|error| {
            let code = match error.raw_os_error() {
                Some(libc::ENODEV) | Some(libc::ENXIO) => NetworkErrorCode::InterfaceGone,
                Some(libc::EPERM) | Some(libc::EACCES) | Some(libc::EINVAL) => {
                    NetworkErrorCode::BindingUnavailable
                }
                _ => NetworkErrorCode::BindingUnavailable,
            };
            NetworkError::new(
                code,
                format!("could not bind socket to adapter {device}: {error}"),
            )
        })
}

#[cfg(windows)]
fn bind_socket_to_device(
    socket: &Socket,
    device: &str,
    family: IpFamily,
) -> Result<(), NetworkError> {
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::AsRawSocket;

    #[link(name = "iphlpapi")]
    unsafe extern "system" {
        fn ConvertInterfaceAliasToLuid(alias: *const u16, luid: *mut u64) -> u32;
        fn ConvertInterfaceLuidToIndex(luid: *const u64, index: *mut u32) -> u32;
    }
    #[link(name = "ws2_32")]
    unsafe extern "system" {
        fn setsockopt(
            socket: usize,
            level: i32,
            optname: i32,
            optval: *const i8,
            optlen: i32,
        ) -> i32;
        fn WSAGetLastError() -> i32;
    }
    const IPPROTO_IP: i32 = 0;
    const IPPROTO_IPV6: i32 = 41;
    const UNICAST_IF: i32 = 31;

    let mut wide: Vec<u16> = std::ffi::OsStr::new(device).encode_wide().collect();
    wide.push(0);
    let mut luid: u64 = 0;
    // SAFETY: `wide` is NUL-terminated and `luid` points to a valid u64 for the call.
    let status = unsafe { ConvertInterfaceAliasToLuid(wide.as_ptr(), &mut luid) };
    if status != 0 {
        return Err(NetworkError::new(
            NetworkErrorCode::InvalidInterface,
            format!("could not resolve adapter {device} (Windows {status})"),
        ));
    }
    let mut index: u32 = 0;
    // SAFETY: `luid` and `index` are valid pointers for the call.
    let status = unsafe { ConvertInterfaceLuidToIndex(&luid, &mut index) };
    if status != 0 {
        return Err(NetworkError::new(
            NetworkErrorCode::InterfaceGone,
            format!("could not resolve adapter index for {device} (Windows {status})"),
        ));
    }
    // IPv4 takes the interface index in network byte order; IPv6 takes it as a native ULONG.
    let (level, value): (i32, u32) = match family {
        IpFamily::V4 => (IPPROTO_IP, index.to_be()),
        IpFamily::V6 => (IPPROTO_IPV6, index),
    };
    let raw = socket.as_raw_socket() as usize;
    // SAFETY: the socket handle is valid and `value` lives for the duration of the call.
    let result = unsafe {
        setsockopt(
            raw,
            level,
            UNICAST_IF,
            (&value as *const u32).cast::<i8>(),
            std::mem::size_of::<u32>() as i32,
        )
    };
    if result != 0 {
        // SAFETY: WSAGetLastError has no preconditions.
        let wsa = unsafe { WSAGetLastError() };
        let code = match wsa {
            10049 | 10022 => NetworkErrorCode::InterfaceGone,
            _ => NetworkErrorCode::BindingUnavailable,
        };
        return Err(NetworkError::new(
            code,
            format!("could not bind socket to adapter {device} (WSA {wsa})"),
        ));
    }
    Ok(())
}

#[cfg(not(any(target_os = "linux", windows)))]
fn bind_socket_to_device(
    _socket: &Socket,
    device: &str,
    _family: IpFamily,
) -> Result<(), NetworkError> {
    Err(NetworkError::new(
        NetworkErrorCode::BindingUnavailable,
        format!("interface binding is unavailable on this platform for adapter {device}"),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{Ipv4Addr, Ipv6Addr};

    #[test]
    fn error_codes_are_stable_and_machine_readable() {
        let error = NetworkError {
            code: NetworkErrorCode::BindingUnavailable,
            detail: "test adapter".into(),
        };
        assert_eq!(error.code.as_str(), "ERR_INTERFACE_BINDING_UNAVAILABLE");
        assert!(
            error
                .to_string()
                .starts_with("ERR_INTERFACE_BINDING_UNAVAILABLE:")
        );
    }

    #[test]
    fn invalid_adapter_names_fail_closed() {
        assert!(matches!(
            validate_interface_name(""),
            Err(NetworkError {
                code: NetworkErrorCode::InvalidInterface,
                ..
            })
        ));
        assert!(matches!(
            validate_interface_name("bad\0name"),
            Err(NetworkError {
                code: NetworkErrorCode::InvalidInterface,
                ..
            })
        ));
        assert!(validate_interface_name("Ethernet").is_ok());
    }

    #[tokio::test]
    async fn resolves_literals_without_dns_and_filters_family() {
        let v4 = resolve_host("127.0.0.1", 80, Some(IpFamily::V4), Duration::from_secs(1))
            .await
            .unwrap();
        assert_eq!(
            v4,
            vec![SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 80)]
        );
        assert!(matches!(
            resolve_host("127.0.0.1", 80, Some(IpFamily::V6), Duration::from_secs(1)).await,
            Err(NetworkError {
                code: NetworkErrorCode::NoCompatibleRoute,
                ..
            })
        ));
        let v6 = resolve_host("[::1]", 81, Some(IpFamily::V6), Duration::from_secs(1))
            .await
            .unwrap();
        assert_eq!(
            v6,
            vec![SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), 81)]
        );
    }

    #[tokio::test]
    async fn loopback_connects_without_default_route_fallback_for_bad_interface() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let options = ConnectOptions {
            interface: Some("plexo-no-such-adapter".into()),
            timeout: Duration::from_secs(2),
            ..Default::default()
        };
        // Loopback never leaves the host, matching the TS connectRoute behavior. Non-loopback
        // targets reject invalid adapters before connecting.
        let stream = connect_bound(addr, &options).await.unwrap();
        drop(stream);
        assert!(matches!(
            connect_bound("192.0.2.1:80".parse().unwrap(), &options).await,
            Err(NetworkError {
                code: NetworkErrorCode::InvalidInterface,
                ..
            })
        ));
    }

    #[tokio::test]
    async fn loopback_proxy_skips_non_loopback_source_bind() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        // A real LAN adapter carries a non-loopback local_address (e.g. 192.0.2.10 or IPv6);
        // connecting to a local proxy on 127.0.0.1 must not try to bind that LAN source IP.
        let lan_v4 = ConnectOptions {
            interface: Some("Wi-Fi".into()),
            local_address: Some(IpAddr::V4(Ipv4Addr::new(192, 0, 2, 10))),
            family: Some(IpFamily::V4),
            timeout: Duration::from_secs(2),
        };
        let stream = connect_bound(addr, &lan_v4).await.unwrap();
        drop(stream);

        let lan_v6 = ConnectOptions {
            interface: Some("Wi-Fi".into()),
            local_address: Some(IpAddr::V6("2001:db8::1".parse().unwrap())),
            family: Some(IpFamily::V6),
            timeout: Duration::from_secs(2),
        };
        let stream = connect_bound(addr, &lan_v6).await.unwrap();
        drop(stream);
    }
}
