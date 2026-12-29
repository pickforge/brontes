# Builds the plugin for development. install.sh sets it up for a user.
ROOT := ../..
OUT ?= build
HEADER := $(ROOT)/crates/pickforge-cursor/include/brontes_cursor.h
ENGINE := $(OUT)/engine/release/libpickforge_cursor.a

$(OUT)/brontes-cursor.so: plugin.cpp build.sh Makefile $(HEADER) $(ENGINE)
	cp plugin.cpp build.sh $(HEADER) $(ENGINE) $(OUT)
	$(OUT)/build.sh
	ln -sf "$$(cd $(OUT) && ls brontes-cursor-*.so)" $@

.PHONY: engine clean
$(ENGINE): engine
engine:
	cargo build --release --locked --manifest-path $(ROOT)/Cargo.toml --target-dir $(abspath $(OUT))/engine -p pickforge-brontes-cursor

clean:
	rm -rf $(OUT)
