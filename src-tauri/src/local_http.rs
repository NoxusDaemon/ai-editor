//! Requests to model servers on this computer, sent from here instead of the
//! webview so that those servers needn't allow other origins (CORS), which
//! many local ones don't (a quick Python server, llama.cpp's without `--cors`).
//!
//! Only what an OpenAI-compatible API needs gets through: GET or POST over
//! plain HTTP to `localhost`, `*.localhost` or `127.0.0.1`, at a path ending in
//! `/models`, `/chat/completions` or `/embeddings`, with no headers but
//! `Content-Type` and `Authorization`. Every name resolves to this computer,
//! redirects aren't followed and proxies aren't used, so nothing sent here
//! leaves the machine: what else the window may reach is still up to its
//! content security policy.

use std::collections::HashMap;
use std::error::Error;
use std::io;
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use reqwest::header::{AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue};
use reqwest::redirect::Policy;
use reqwest::{Client, Method, RequestBuilder, Url};
use serde::{Deserialize, Serialize};
use tauri::State;
use tauri::async_runtime::JoinHandle;
use tauri::ipc::{Channel, InvokeResponseBody};

/// The OpenAI-compatible endpoints the app uses, after the API's base URL.
const ENDPOINTS: [&str; 3] = ["/models", "/chat/completions", "/embeddings"];

#[derive(Debug, Deserialize)]
pub struct LocalRequest {
    url: String,
    method: String,
    headers: Vec<(String, String)>,
    body: Option<String>,
}

/// What the page hears about a request, in order: the response's head, its
/// body as raw chunks, then the end, or an error at any point.
#[derive(Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Event {
    Head {
        status: u16,
        status_text: String,
        headers: Vec<(String, String)>,
    },
    End,
    Error {
        message: String,
    },
}

/// Resolves every name to this computer.
struct Loopback;

impl Resolve for Loopback {
    fn resolve(&self, _name: Name) -> Resolving {
        // Port 0 takes the URL's.
        let addrs: Addrs = Box::new(
            [
                SocketAddr::from((Ipv4Addr::LOCALHOST, 0)),
                SocketAddr::from((Ipv6Addr::LOCALHOST, 0)),
            ]
            .into_iter(),
        );
        Box::pin(std::future::ready(Ok(addrs)))
    }
}

/// The client, and the requests still running by id, to stop them.
pub struct LocalHttp {
    client: Client,
    next_id: AtomicU32,
    running: Arc<Mutex<HashMap<u32, JoinHandle<()>>>>,
}

impl LocalHttp {
    pub fn new() -> reqwest::Result<Self> {
        let client = Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .dns_resolver(Loopback)
            .build()?;
        Ok(Self {
            client,
            next_id: AtomicU32::new(1),
            running: Arc::default(),
        })
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The request as it will be sent, if it is one this module allows.
fn prepare(client: &Client, request: LocalRequest) -> Result<RequestBuilder, String> {
    let url = Url::parse(&request.url).map_err(|_| format!("{} isn't an address.", request.url))?;
    let local = matches!(url.host_str(), Some(host) if host == "localhost" || host.ends_with(".localhost") || host == "127.0.0.1");
    if url.scheme() != "http" || !local {
        return Err(format!(
            "{url} isn't a plain HTTP address on this computer."
        ));
    }
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || !ENDPOINTS
            .iter()
            .any(|endpoint| url.path().ends_with(endpoint))
    {
        return Err(format!(
            "{url} isn't an OpenAI-compatible model list, chat or embeddings address."
        ));
    }
    let method = match request.method.as_str() {
        "GET" => Method::GET,
        "POST" => Method::POST,
        other => return Err(format!("{other} requests can't be sent.")),
    };
    let mut headers = HeaderMap::new();
    for (name, value) in &request.headers {
        let name = HeaderName::from_bytes(name.as_bytes())
            .ok()
            .filter(|name| *name == CONTENT_TYPE || *name == AUTHORIZATION)
            .ok_or_else(|| format!("The {name} header can't be sent."))?;
        let value = HeaderValue::from_str(value)
            .map_err(|_| format!("The {name} header's value can't be sent."))?;
        headers.insert(name, value);
    }
    let builder = client.request(method, url).headers(headers);
    Ok(match request.body {
        Some(body) => builder.body(body),
        None => builder,
    })
}

/// What went wrong, in words for the page's "not reachable: …" message.
fn describe(error: &reqwest::Error) -> String {
    if error.is_timeout() {
        return "it didn't answer in time".into();
    }
    // The innermost cause says what happened; reqwest's own message only names the URL.
    let mut cause: &dyn Error = error;
    loop {
        if let Some(io) = cause.downcast_ref::<io::Error>() {
            match io.kind() {
                io::ErrorKind::ConnectionRefused => {
                    return "nothing is accepting connections on that port".into();
                }
                io::ErrorKind::ConnectionReset | io::ErrorKind::ConnectionAborted => {
                    return "it closed the connection".into();
                }
                _ => {}
            }
        }
        match cause.source() {
            Some(source) => cause = source,
            None => return cause.to_string(),
        }
    }
}

fn emit(channel: &Channel<InvokeResponseBody>, event: &Event) -> Result<(), String> {
    let json = serde_json::to_string(event).map_err(|error| error.to_string())?;
    channel
        .send(InvokeResponseBody::Json(json))
        .map_err(|error| error.to_string())
}

/// Sends the request and passes the response on as it arrives.
async fn forward(
    request: RequestBuilder,
    channel: &Channel<InvokeResponseBody>,
) -> Result<(), String> {
    let mut response = request.send().await.map_err(|error| describe(&error))?;
    let status = response.status();
    let headers = response
        .headers()
        .iter()
        .filter_map(|(name, value)| Some((name.to_string(), value.to_str().ok()?.to_owned())))
        .collect();
    emit(
        channel,
        &Event::Head {
            status: status.as_u16(),
            status_text: status.canonical_reason().unwrap_or_default().to_owned(),
            headers,
        },
    )?;
    while let Some(chunk) = response.chunk().await.map_err(|error| describe(&error))? {
        channel
            .send(InvokeResponseBody::Raw(chunk.to_vec()))
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

/// Starts a request to a server on this computer and returns its id, for
/// `local_http_cancel`. The response comes through `on_event`.
#[tauri::command]
pub fn local_http_send(
    state: State<'_, LocalHttp>,
    request: LocalRequest,
    on_event: Channel<InvokeResponseBody>,
) -> Result<u32, String> {
    let prepared = prepare(&state.client, request)?;
    let id = state.next_id.fetch_add(1, Ordering::Relaxed);
    let running = state.running.clone();
    // Held while spawning, so the task can't remove itself before it is listed.
    let mut tasks = lock(&state.running);
    let task = tauri::async_runtime::spawn(async move {
        let last = match forward(prepared, &on_event).await {
            Ok(()) => Event::End,
            Err(message) => Event::Error { message },
        };
        let _ = emit(&on_event, &last);
        lock(&running).remove(&id);
    });
    tasks.insert(id, task);
    Ok(id)
}

/// Stops a request, closing its connection so the server stops too.
#[tauri::command]
pub fn local_http_cancel(state: State<'_, LocalHttp>, id: u32) {
    if let Some(task) = lock(&state.running).remove(&id) {
        task.abort();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::thread;

    fn request(url: &str) -> LocalRequest {
        LocalRequest {
            url: url.into(),
            method: "POST".into(),
            headers: vec![
                ("Content-Type".into(), "application/json".into()),
                ("Authorization".into(), "Bearer sk-test".into()),
            ],
            body: Some("{}".into()),
        }
    }

    #[test]
    fn allows_only_model_endpoints_on_this_computer() {
        let client = LocalHttp::new().unwrap().client;
        for url in [
            "http://127.0.0.1:8080/v1/models",
            "http://localhost:1234/v1/chat/completions",
            "http://LOCALHOST/openai/v1/embeddings",
            "http://ollama.localhost:11434/v1/chat/completions",
        ] {
            assert!(prepare(&client, request(url)).is_ok(), "{url}");
        }
        for url in [
            "https://localhost/v1/models",
            "http://192.168.1.5:8000/v1/models",
            "http://127.0.0.2/v1/models",
            "http://[::1]/v1/models",
            "http://localhost.example.com/v1/models",
            "http://localhost:1234/v1/admin",
            "http://localhost:1234/v1/models?x=1",
            "http://user:secret@localhost/v1/models",
            "file:///v1/models",
            "not a url",
        ] {
            assert!(prepare(&client, request(url)).is_err(), "{url}");
        }

        let mut delete = request("http://localhost/v1/models");
        delete.method = "DELETE".into();
        assert!(prepare(&client, delete).is_err());
        let mut cookie = request("http://localhost/v1/models");
        cookie.headers.push(("Cookie".into(), "a=b".into()));
        assert_eq!(
            prepare(&client, cookie).unwrap_err(),
            "The Cookie header can't be sent."
        );
    }

    /// Answers one request with `response`, returning what was received.
    fn serve_once(response: &'static str) -> (u16, thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut head = String::new();
            let mut length = 0;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    length = value.trim().parse().unwrap();
                }
                head.push_str(&line);
                if line == "\r\n" {
                    break;
                }
            }
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            stream.write_all(response.as_bytes()).unwrap();
            head + &String::from_utf8(body).unwrap()
        });
        (port, handle)
    }

    #[test]
    fn streams_the_response_from_a_server_on_any_local_name() {
        let (port, server) = serve_once(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {\"hi\":1}\n\ndata: [DONE]\n\n",
        );
        let received = Arc::new(Mutex::new(Vec::<InvokeResponseBody>::new()));
        let sink = received.clone();
        let channel = Channel::new(move |body| {
            lock(&sink).push(body);
            Ok(())
        });
        let client = LocalHttp::new().unwrap().client;
        // Resolved to this computer by the client, whatever DNS would say.
        let url = format!("http://some-model-server.localhost:{port}/v1/chat/completions");

        tauri::async_runtime::block_on(forward(prepare(&client, request(&url)).unwrap(), &channel))
            .unwrap();

        let sent = server.join().unwrap();
        assert!(
            sent.starts_with("POST /v1/chat/completions HTTP/1.1\r\n"),
            "{sent}"
        );
        assert!(sent.contains("authorization: Bearer sk-test\r\n"), "{sent}");
        assert!(sent.ends_with("\r\n\r\n{}"), "{sent}");

        let received = lock(&received);
        let InvokeResponseBody::Json(head) = &received[0] else {
            panic!("expected the head first");
        };
        assert!(
            head.starts_with(r#"{"type":"head","status":200,"statusText":"OK","headers":["#),
            "{head}"
        );
        let body: Vec<u8> = received[1..]
            .iter()
            .flat_map(|message| match message {
                InvokeResponseBody::Raw(bytes) => bytes.clone(),
                InvokeResponseBody::Json(json) => panic!("unexpected {json}"),
            })
            .collect();
        assert_eq!(body, b"data: {\"hi\":1}\n\ndata: [DONE]\n\n");
    }

    #[test]
    fn says_why_a_server_is_unreachable() {
        // A port that was just free.
        let port = TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let channel = Channel::new(|_| Ok(()));
        let client = LocalHttp::new().unwrap().client;
        let url = format!("http://127.0.0.1:{port}/v1/models");

        let error = tauri::async_runtime::block_on(forward(
            prepare(&client, request(&url)).unwrap(),
            &channel,
        ))
        .unwrap_err();

        assert_eq!(error, "nothing is accepting connections on that port");
    }
}
