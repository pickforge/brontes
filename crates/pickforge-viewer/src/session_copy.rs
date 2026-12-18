//! Copies text the human copies inside the session to the host clipboard.
//!
//! A copy in the session, such as Ctrl+C in a browser, makes an app there
//! own the session CLIPBOARD. `Watch` sees that through XFixes and tells
//! the event loop, which checks for a live control grant. Copies made
//! without one, such as the agent's, stay in the session. With a grant,
//! `copy` reads the text from the session display, bounded in size and
//! time, and makes it the host clipboard. Only UTF-8 text is copied. No log
//! line, error or event holds the text.
//!
//! The event loop marks each new grant with `Marker`, a client message that
//! the X server orders after every selection change it handled before. So
//! an owner change from before the grant never counts as a copy under it,
//! however late the watch thread reads it.

use crate::capture::connect_display;
use crate::clipboard::{self, PasteStop, Refusal, READ_TIMEOUT};
use crate::protocol::Backend;
use std::thread;
use x11rb::connection::{Connection, RequestConnection as _};
use x11rb::protocol::xfixes::{self, ConnectionExt as _, SelectionEventMask};
use x11rb::protocol::xproto::{
    Atom, AtomEnum, ClientMessageEvent, ConnectionExt as _, CreateWindowAux, EventMask, PropMode,
    SelectionNotifyEvent, Window, WindowClass, SELECTION_NOTIFY_EVENT,
};
use x11rb::protocol::Event;
use x11rb::rust_connection::RustConnection;
use x11rb::wrapper::ConnectionExt as _;
use x11rb::{CURRENT_TIME, NONE};
use zeroize::Zeroizing;

/// Most bytes one copy carries to the host.
pub const MAX_COPY_BYTES: usize = 1 << 20;

/// An app in the session took the CLIPBOARD after grant mark `epoch`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Owned {
    pub epoch: u32,
    pub owner: Window,
    pub time: u32,
}

/// Watches the session CLIPBOARD owner on its own connection.
pub struct Watch {
    conn: RustConnection,
    window: Window,
    mark: Atom,
    clipboard: Atom,
}

/// Marks a new grant in the order of the watch's events.
pub struct Marker {
    conn: RustConnection,
    window: Window,
    mark: Atom,
}

/// Connects the watch and its marker to the session display.
pub fn connect(display: u32) -> Result<(Watch, Marker), String> {
    let failed = |e: &dyn std::fmt::Display| e.to_string();
    let conn = connect_display(display).map_err(|e| e.to_string())?;
    conn.extension_information(xfixes::X11_EXTENSION_NAME)
        .map_err(|e| failed(&e))?
        .ok_or("the session has no XFIXES")?;
    conn.xfixes_query_version(2, 0)
        .map_err(|e| failed(&e))?
        .reply()
        .map_err(|e| failed(&e))?;
    let clipboard = intern(&conn, b"CLIPBOARD").map_err(|e| failed(&e))?;
    let mark = intern(&conn, b"PICKFORGE_COPY_GRANT").map_err(|e| failed(&e))?;
    let root = conn.setup().roots[0].root;
    let window = hidden_window(&conn, root).map_err(|e| failed(&e))?;
    conn.xfixes_select_selection_input(root, clipboard, SelectionEventMask::SET_SELECTION_OWNER)
        .map_err(|e| failed(&e))?;
    conn.flush().map_err(|e| failed(&e))?;
    let marker = Marker {
        conn: connect_display(display).map_err(|e| e.to_string())?,
        window,
        mark,
    };
    Ok((
        Watch {
            conn,
            window,
            mark,
            clipboard,
        },
        marker,
    ))
}

impl Watch {
    /// Calls `copied` each time an app in the session takes the CLIPBOARD.
    /// Returns only when the session display fails, for example at its end.
    pub fn run(self, copied: impl Fn(Owned)) -> Result<(), String> {
        let mut epoch = 0;
        loop {
            match self.conn.wait_for_event().map_err(|e| e.to_string())? {
                Event::ClientMessage(e) if e.window == self.window && e.type_ == self.mark => {
                    epoch = e.data.as_data32()[0];
                }
                Event::XfixesSelectionNotify(e)
                    if e.selection == self.clipboard && e.owner != NONE =>
                {
                    copied(Owned {
                        epoch,
                        owner: e.owner,
                        time: e.selection_timestamp,
                    })
                }
                _ => {}
            }
        }
    }
}

impl Marker {
    /// Sends grant mark `epoch` to the watch. False when the session
    /// display failed.
    pub fn mark(&self, epoch: u32) -> bool {
        let event = ClientMessageEvent::new(32, self.window, self.mark, [epoch, 0, 0, 0, 0]);
        self.conn
            .send_event(false, self.window, EventMask::NO_EVENT, event)
            .is_ok()
            && self.conn.flush().is_ok()
    }
}

/// Reads the CLIPBOARD that `owned` took and makes it the host clipboard.
/// Once `stopped` is set, for example because control ended, it reads no
/// further byte and offers nothing.
pub fn copy(
    display: u32,
    backend: Backend,
    owned: Owned,
    stopped: &PasteStop,
) -> Result<(), Refusal> {
    let conn = connect_display(display).map_err(|_| Refusal::Unavailable)?;
    let bytes = clipboard::read_x11_bytes(
        &conn,
        0,
        READ_TIMEOUT,
        MAX_COPY_BYTES,
        stopped,
        Some((owned.owner, owned.time)),
    )?;
    drop(conn);
    if bytes.is_empty() || std::str::from_utf8(&bytes).is_err() {
        return Err(Refusal::Empty);
    }
    stopped.while_wanted(|| match backend {
        Backend::Wayland => write_wayland(&bytes),
        Backend::X11 => write_x11(bytes),
    })?
}

/// Offers the text through data-control. A thread serves it until another
/// app takes the clipboard.
fn write_wayland(bytes: &[u8]) -> Result<(), Refusal> {
    use wl_clipboard_rs::copy::{MimeType, Options, Source};
    Options::new()
        .copy(Source::Bytes(bytes.into()), MimeType::Text)
        .map_err(|_| Refusal::Unavailable)
}

/// Takes the host CLIPBOARD on a new connection. A thread answers requests
/// for the text until another client takes the selection.
fn write_x11(bytes: Zeroizing<Vec<u8>>) -> Result<(), Refusal> {
    let (conn, screen) = x11rb::connect(None).map_err(|_| Refusal::Unavailable)?;
    let owner = Owner::new(conn, screen).map_err(|_| Refusal::Unavailable)?;
    thread::spawn(move || owner.serve(&bytes));
    Ok(())
}

fn intern(conn: &RustConnection, name: &[u8]) -> Result<Atom, Box<dyn std::error::Error>> {
    Ok(conn.intern_atom(false, name)?.reply()?.atom)
}

/// An unmapped input-only window, for selection and client message events.
fn hidden_window(
    conn: &RustConnection,
    root: Window,
) -> Result<Window, Box<dyn std::error::Error>> {
    let window = conn.generate_id()?;
    conn.create_window(
        0,
        window,
        root,
        -1,
        -1,
        1,
        1,
        0,
        WindowClass::INPUT_ONLY,
        0,
        &CreateWindowAux::new(),
    )?;
    Ok(window)
}

/// A hidden window that owns the host CLIPBOARD.
struct Owner {
    conn: RustConnection,
    window: u32,
    clipboard: Atom,
    utf8: Atom,
    targets: Atom,
    plain: Atom,
}

impl Owner {
    fn new(conn: RustConnection, screen: usize) -> Result<Owner, Box<dyn std::error::Error>> {
        let root = conn.setup().roots.get(screen).ok_or("no screen")?.root;
        let window = hidden_window(&conn, root)?;
        let owner = Owner {
            clipboard: intern(&conn, b"CLIPBOARD")?,
            utf8: intern(&conn, b"UTF8_STRING")?,
            targets: intern(&conn, b"TARGETS")?,
            plain: intern(&conn, b"text/plain;charset=utf-8")?,
            conn,
            window,
        };
        owner
            .conn
            .set_selection_owner(window, owner.clipboard, CURRENT_TIME)?;
        if owner
            .conn
            .get_selection_owner(owner.clipboard)?
            .reply()?
            .owner
            != window
        {
            return Err("another client kept the clipboard".into());
        }
        Ok(owner)
    }

    /// Answers requests until the selection is lost or the server fails.
    fn serve(self, bytes: &[u8]) {
        while let Ok(event) = self.conn.wait_for_event() {
            match event {
                Event::SelectionRequest(request) => {
                    let property = if request.property == NONE {
                        request.target
                    } else {
                        request.property
                    };
                    let answered = self.answer(request.requestor, property, request.target, bytes);
                    let _ = self.conn.send_event(
                        false,
                        request.requestor,
                        x11rb::protocol::xproto::EventMask::NO_EVENT,
                        SelectionNotifyEvent {
                            response_type: SELECTION_NOTIFY_EVENT,
                            sequence: 0,
                            time: request.time,
                            requestor: request.requestor,
                            selection: request.selection,
                            target: request.target,
                            property: if answered { property } else { NONE },
                        },
                    );
                    let _ = self.conn.flush();
                }
                Event::SelectionClear(e) if e.selection == self.clipboard => break,
                _ => {}
            }
        }
        let _ = self.conn.destroy_window(self.window);
        let _ = self.conn.flush();
    }

    /// Writes the asked target to `property`. False refuses the request.
    fn answer(&self, requestor: u32, property: Atom, target: Atom, bytes: &[u8]) -> bool {
        if target == self.targets {
            self.conn
                .change_property32(
                    PropMode::REPLACE,
                    requestor,
                    property,
                    AtomEnum::ATOM,
                    &[self.targets, self.utf8, self.plain],
                )
                .is_ok()
        } else if target == self.utf8 || target == self.plain {
            self.conn
                .change_property8(PropMode::REPLACE, requestor, property, target, bytes)
                .is_ok()
        } else {
            false
        }
    }
}
