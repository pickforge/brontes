// The living Brontes cursor for Hyprland.
//
// The desktop theme marks its images. When one of them becomes the cursor,
// this plugin replaces it with frames from the shared engine. Hyprland puts
// each frame on the hardware cursor plane, so nothing on the screen is redrawn
// and the pointer keeps its latency. Any other image, such as a game's own
// cursor, stays as it is. The plugin hooks no function.

#include <hyprland/src/Compositor.hpp>
#include <hyprland/src/config/ConfigValue.hpp>
#include <hyprland/src/config/values/types/BoolValue.hpp>
#include <hyprland/src/config/values/types/FloatValue.hpp>
#include <hyprland/src/desktop/view/WLSurface.hpp>
#include <hyprland/src/event/EventBus.hpp>
#include <hyprland/src/managers/eventLoop/EventLoopManager.hpp>
#include <hyprland/src/managers/input/InputManager.hpp>
#include <hyprland/src/managers/eventLoop/EventLoopTimer.hpp>
#include <hyprland/src/output/Monitor.hpp>
#include <hyprland/src/plugins/PluginAPI.hpp>
#include <hyprland/src/pointer/PointerManager.hpp>
#include <hyprland/src/pointer/cursor/CursorManager.hpp>
#include <hyprland/src/managers/SeatManager.hpp>
#include <hyprland/src/protocols/CursorShape.hpp>
#include <hyprland/src/protocols/core/Compositor.hpp>
#include <hyprland/src/protocols/core/Seat.hpp>
#include <hyprland/src/render/Renderer.hpp>
#include <hyprland/src/state/MonitorState.hpp>

#include <algorithm>
#include <chrono>
#include <cmath>
#include <linux/input-event-codes.h>
#include <stdexcept>
#include <vector>

#include "brontes_cursor.h"

// The cursor that the focused client asked for, and whether Hyprland shows it.
// Neither is public, and an explicit instantiation may name a private member.
auto& clientCursor(CInputManager& manager);
bool  clientCursorShown(CInputManager& manager);
template <auto CURSOR, auto SHOWN>
struct SPrivate {
    friend auto& clientCursor(CInputManager& manager) {
        return manager.*CURSOR;
    }
    friend bool clientCursorShown(CInputManager& manager) {
        return (manager.*SHOWN)();
    }
};
template struct SPrivate<&CInputManager::m_cursorSurfaceInfo, &CInputManager::cursorImageUnlocked>;

namespace {
    // Room for the ring, the trail and a grown cursor around the hotspot.
    constexpr double ROOM = 176;
    // The largest cursor plane of common GPUs. A larger image leaves the plane.
    constexpr double PLANE = 256;

    double seconds() {
        return std::chrono::duration<double>(std::chrono::steady_clock::now().time_since_epoch()).count();
    }

    class CLivingCursor {
      public:
        explicit CLivingCursor(HANDLE handle) {
            const auto add = [handle]<typename T>(SP<T> value) {
                HyprlandAPI::addConfigValueV2(handle, value);
                return value;
            };
            using namespace Config::Values;
            m_size   = add(makeShared<CFloatValue>("plugin:brontes_cursor:size", "Cursor size, 1 is 24 logical pixels", 1.F));
            m_trail  = add(makeShared<CFloatValue>("plugin:brontes_cursor:trail", "Strength of the motion trail, 0 turns it off", 1.F));
            m_shake  = add(makeShared<CBoolValue>("plugin:brontes_cursor:shake", "Grow while the pointer is shaken", true));
            m_marble = add(makeShared<CBoolValue>("plugin:brontes_cursor:marble", "Light core with a dark rim", false));

            m_cursor = brontes_cursor_new(config());
            if (!m_cursor)
                throw std::runtime_error("[brontes-cursor] cannot start the engine");

            m_timer = makeShared<CEventLoopTimer>(
                std::nullopt,
                [this](SP<CEventLoopTimer>, void*) {
                    if (const auto MONITOR = monitor())
                        schedule(MONITOR);
                },
                nullptr);
            g_pEventLoopManager->addTimer(m_timer);

            auto& events = Event::bus()->m_events;
            m_changed    = Pointer::mgr()->m_events.cursorChanged.listen([this] { onChanged(); });
            m_moved      = events.input.mouse.move.listen([this](Vector2D, Event::SCallbackInfo&) { wake(); });
            m_button     = events.input.mouse.button.listen([this](IPointer::SButtonEvent e, Event::SCallbackInfo&) { onButton(e); });
            m_frame      = events.render.preChecks.listen([this](PHLMONITOR monitor) { onFrame(monitor); });
            // A new request replaces the surface that this plugin followed.
            const auto RENEW = [this] {
                if (!watched())
                    unwatch();
            };
            m_requested = g_pSeatManager->m_events.setCursor.listen([RENEW](const CSeatManager::SSetCursorEvent&) { RENEW(); });
            m_named     = PROTO::cursorShape->m_events.setShape.listen([RENEW](const CCursorShapeProtocol::SSetShapeEvent&) { RENEW(); });
            m_reloaded   = events.config.reloaded.listen([this] {
                brontes_cursor_configure(m_cursor, config());
                repaint();
            });
            m_layout     = events.monitor.layoutChanged.listen([this] { repaint(); });
            onChanged();
        }

        ~CLivingCursor() {
            m_changed.reset();
            if (g_pEventLoopManager)
                g_pEventLoopManager->removeTimer(m_timer);
            if (const auto SURFACE = watched())
                giveBack(SURFACE);
            else if (m_active && g_pHyprRenderer)
                g_pHyprRenderer->setCursorFromName(std::string{g_pHyprRenderer->m_lastCursorData.name}, true);
            unwatch();
            brontes_cursor_free(m_cursor);
        }

        CLivingCursor(const CLivingCursor&)            = delete;
        CLivingCursor& operator=(const CLivingCursor&) = delete;

      private:
        BrontesCursorConfig config() const {
            static auto ANIMATIONS = CConfigValue<Config::INTEGER>("animations:enabled");
            return {
                .size           = sc<float>(m_size->value()),
                .trail          = sc<float>(m_trail->value()),
                .shake          = sc<bool>(m_shake->value()),
                .marble         = sc<bool>(m_marble->value()),
                .reduced_motion = !*ANIMATIONS,
            };
        }

        // Something other than this plugin set or cleared the cursor.
        void onChanged() {
            if (m_setting)
                return;
            if (!watched())
                unwatch();

            const auto& image = Pointer::mgr()->currentCursorImage();
            if (image.pBuffer) {
                const auto [data, format, stride] = image.pBuffer->beginDataPtr(0);
                int32_t shape                     = -1;
                if (data && stride == sc<size_t>(image.size.x) * 4)
                    shape = brontes_cursor_read_mark(rc<const uint32_t*>(data), sc<size_t>(image.size.x * image.size.y), sc<size_t>(image.size.x));
                image.pBuffer->endDataPtr();
                m_themed = shape >= 0;
                take(shape);
            } else if (const auto SURFACE = image.surface.lock()) {
                if (!m_themed || surfaceShape(SURFACE->resource()) < 0) {
                    take(-1);
                    return;
                }
                watch(SURFACE);
                nextFrame(PENDING_LOOK);
            } else {
                m_active = false;
                m_blank  = true;
            }
        }

        static int32_t surfaceShape(SP<CWLSurfaceResource> surface) {
            if (!surface || !surface->m_role || surface->m_role->role() != SURFACE_ROLE_CURSOR || !surface->m_current.texture)
                return -1;
            const auto& pixels = CCursorSurfaceRole::cursorPixelData(surface);
            const auto  width  = sc<size_t>(surface->m_current.bufferSize.x);
            const auto  height = sc<size_t>(surface->m_current.bufferSize.y);
            if (pixels.empty() || pixels.size() < width * height * 4)
                return -1;
            return brontes_cursor_read_mark(rc<const uint32_t*>(pixels.data()), width * height, width);
        }

        void take(int32_t shape) {
            if (shape < 0) {
                m_active = false;
                m_blank  = false;
                return;
            }
            brontes_cursor_shape(m_cursor, shape, !m_active);
            if (!m_active) {
                const auto POS = Pointer::mgr()->position();
                brontes_cursor_warp(m_cursor, POS.x, POS.y);
                if (m_blank)
                    brontes_cursor_appear(m_cursor);
            }
            const bool CONTINUES = m_active && m_buffer;
            m_active             = true;
            m_blank              = false;
            if (CONTINUES) {
                // The next frame starts the change from what was on screen.
                show();
                m_awake = false;
                wake();
            } else
                repaint();
        }

        // Hyprland sets a client's surface again on every pointer event, which
        // would upload two images each time. It drops a repeated name at once, so
        // a surface from the theme becomes the name of its shape.
        void rename(int32_t shape) {
            const auto SURFACE = watched();
            if (!SURFACE)
                return;
            char name[32];
            if (!brontes_cursor_name(shape, name, sizeof(name)))
                return;
            clientCursor(*g_pInputManager).name = name;
            if (clientCursorShown(*g_pInputManager))
                g_pHyprRenderer->setCursorFromName(name);
        }

        void giveBack(SP<Desktop::View::CWLSurface> surface) {
            auto& client = clientCursor(*g_pInputManager);
            client.name.clear();
            if (clientCursorShown(*g_pInputManager))
                g_pHyprRenderer->setCursorSurface(surface, client.vHotspot.x, client.vHotspot.y);
        }

        // Hyprland no longer follows the surface, but the client may draw another
        // shape on it.
        void watch(SP<Desktop::View::CWLSurface> surface) {
            if (m_resource == surface->resource())
                return;
            unwatch();
            m_resource = surface->resource();
            m_commit   = m_resource->m_events.commit.listen([this] { nextFrame(PENDING_LOOK); });
            m_destroy  = m_resource->m_events.destroy.listen([this] { nextFrame(PENDING_GONE); });
        }

        // Hyprland is still busy with the surface when it reports a change, so the
        // answer waits for the next frame. Hyprland's own queue would not do: it can
        // run a call after it unloaded the plugin.
        enum ePending : uint8_t {
            PENDING_NONE = 0,
            PENDING_LOOK,
            PENDING_GONE,
        };

        void nextFrame(ePending what) {
            m_pending = what;
            if (const auto MONITOR = monitor())
                schedule(MONITOR);
        }

        void resolve() {
            const auto WHAT = std::exchange(m_pending, PENDING_NONE);
            if (WHAT == PENDING_GONE) {
                unwatch();
                clientCursor(*g_pInputManager).name.clear();
                if (clientCursorShown(*g_pInputManager))
                    g_pHyprRenderer->setCursorSurface(nullptr, 0, 0);
            } else if (const auto SURFACE = watched(); SURFACE && WHAT == PENDING_LOOK) {
                if (const auto SHAPE = surfaceShape(SURFACE->resource()); SHAPE >= 0)
                    rename(SHAPE);
                else
                    giveBack(SURFACE);
            }
        }

        // The watched surface, while it is still the client's cursor.
        SP<Desktop::View::CWLSurface> watched() const {
            const auto RESOURCE = m_resource.lock();
            if (!RESOURCE || !g_pInputManager)
                return nullptr;
            const auto& surface = clientCursor(*g_pInputManager).wlSurface;
            return surface->resource() == RESOURCE ? surface : nullptr;
        }

        void unwatch() {
            m_commit.reset();
            m_destroy.reset();
            m_resource.reset();
            m_pending = PENDING_NONE;
        }

        void onButton(const IPointer::SButtonEvent& e) {
            const bool DOWN = e.state == WL_POINTER_BUTTON_STATE_PRESSED;
            m_held          = std::max(0, m_held + (DOWN ? 1 : -1));
            if (!m_active) {
                if (m_held == 0)
                    brontes_cursor_release(m_cursor);
                return;
            }
            if (DOWN) {
                follow();
                brontes_cursor_press(m_cursor, e.button == BTN_LEFT, seconds());
            } else if (m_held == 0)
                brontes_cursor_release(m_cursor);
            wake();
        }

        void follow() {
            const auto POS = Pointer::mgr()->position();
            if (POS == m_pos)
                return;
            m_pos = POS;
            brontes_cursor_move(m_cursor, POS.x, POS.y, seconds());
        }

        static PHLMONITOR monitor() {
            return State::monitorState()->query().vec(Pointer::mgr()->untransformedPosition()).run();
        }

        static void schedule(PHLMONITOR monitor) {
            // A fullscreen game with adaptive sync sets the pace itself.
            if (!monitor->shouldSkipScheduleFrameOnMouseEvent())
                monitor->scheduleFrame(Aquamarine::IOutput::AQ_SCHEDULE_CURSOR_SHAPE);
        }

        void wake() {
            if (!m_active || m_awake)
                return;
            m_awake = true;
            if (const auto MONITOR = monitor())
                schedule(MONITOR);
        }

        void repaint() {
            if (!m_active)
                return;
            const auto MONITOR = monitor();
            if (!MONITOR)
                return;
            follow();
            brontes_cursor_advance(m_cursor, seconds());
            paint(MONITOR);
            m_awake = true;
            schedule(MONITOR);
        }

        void onFrame(PHLMONITOR frame) {
            if (m_pending != PENDING_NONE)
                resolve();
            if (!m_active || !m_awake || frame != monitor())
                return;

            // Hyprland starts a frame at once when nothing else is on its way.
            const double NOW = seconds();
            const double GAP = 1.0 / std::max(30.F, frame->m_refreshRate);
            if (const double LEFT = m_last + GAP - NOW; LEFT > GAP * 0.25) {
                m_timer->updateTimeout(std::chrono::microseconds(sc<int64_t>(LEFT * 1e6)));
                return;
            }
            m_last = NOW;

            follow();
            const auto STEP = brontes_cursor_advance(m_cursor, NOW);
            if (STEP == BRONTES_CURSOR_REST) {
                m_awake = false;
                return;
            }
            if (STEP == BRONTES_CURSOR_PAINT || frame->m_scale != m_scale)
                paint(frame);
            schedule(frame);
        }

        void paint(PHLMONITOR monitor) {
            const double SCALE = monitor->m_scale;
            const auto   MAX   = monitor->m_output->cursorPlaneSize();
            const double LIMIT = MAX.x > 0 && MAX.y > 0 ? std::min(MAX.x, MAX.y) : PLANE;
            const double WANT  = ROOM * SCALE * std::max(1.0, sc<double>(m_size->value()));
            // Even, so the hotspot is a whole pixel. The logical size must round to the same plane size.
            const auto   SIDE = sc<size_t>(std::floor(std::min(WANT, LIMIT) / 2.0)) * 2;
            const double HOT  = SIDE / 2.0;

            m_pixels.resize(SIDE * SIDE);
            if (!brontes_cursor_paint(m_cursor, m_pixels.data(), SIDE, SCALE))
                return;

            m_scale  = monitor->m_scale;
            m_buffer = makeShared<Pointer::Cursor::CCursorBuffer>(rc<const uint8_t*>(m_pixels.data()), Vector2D{sc<double>(SIDE), sc<double>(SIDE)}, Vector2D{HOT, HOT});
            show();
        }

        void show() {
            m_setting = true;
            Pointer::mgr()->setCursorBuffer(m_buffer, m_buffer->size / 2.0 / m_scale, m_scale);
            m_setting = false;
        }

        BrontesCursor*                    m_cursor = nullptr;
        SP<Config::Values::CFloatValue>   m_size, m_trail;
        SP<Config::Values::CBoolValue>    m_shake, m_marble;

        // The cursor on screen is ours.
        bool                              m_active = false;
        // Nothing was on screen, so the next shape fades in.
        bool                              m_blank   = false;
        bool                              m_awake   = false;
        bool                              m_setting = false;
        int                               m_held    = 0;
        float                             m_scale   = 0;
        // When the last frame started.
        double                            m_last    = 0;
        Vector2D                          m_pos     = {-1, -1};
        std::vector<uint32_t>             m_pixels;
        SP<Pointer::Cursor::CCursorBuffer> m_buffer;

        // Hyprland's own images come from the theme.
        bool                              m_themed = false;
        WP<CWLSurfaceResource>            m_resource;
        ePending                          m_pending = PENDING_NONE;
        SP<CEventLoopTimer>               m_timer;
        CHyprSignalListener               m_commit, m_destroy;
        CHyprSignalListener               m_changed, m_moved, m_button, m_frame, m_reloaded, m_layout, m_requested, m_named;
    };

    UP<CLivingCursor> g_cursor;
}

APICALL EXPORT std::string PLUGIN_API_VERSION() {
    return HYPRLAND_API_VERSION;
}

APICALL EXPORT PLUGIN_DESCRIPTION_INFO PLUGIN_INIT(HANDLE handle) {
    // Hyprland's classes change without notice. Never run on another build.
    if (std::string{__hyprland_api_get_hash()} != __hyprland_api_get_client_hash())
        throw std::runtime_error("[brontes-cursor] built for another Hyprland version");

    g_cursor = makeUnique<CLivingCursor>(handle);
    return {"brontes-cursor", "The living Brontes cursor", "Pickforge", "1.0"};
}

APICALL EXPORT void PLUGIN_EXIT() {
    g_cursor.reset();
}
