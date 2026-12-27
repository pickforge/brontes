#!/usr/bin/env bash
# Builds the signed app for a real phone. The key is made once, outside the repository.
# Keep a backup of it: Android only updates an app signed with the same key.
set -euo pipefail
umask 077

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
signing="${BRONTES_PHONE_SIGNING_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/brontes/phone}"
output="${1:-$PWD/brontes-phone.apk}"

mkdir -p "$signing"
exec 9>"$signing/release.lock"
flock 9
if [[ ! -d "$signing/key" ]]; then
    staged="$(mktemp -d "$signing/key.XXXXXX")"
    trap 'rm -rf -- "$staged"' EXIT
    openssl rand -hex 32 > "$staged/password"
    keytool -genkeypair -alias brontes-phone -keyalg RSA -keysize 3072 -validity 10000 \
        -dname 'CN=Brontes phone' -storetype PKCS12 -keystore "$staged/release.p12" \
        -storepass:file "$staged/password" -keypass:file "$staged/password" > /dev/null
    mv -T "$staged" "$signing/key"
fi

cd "$here"
BRONTES_PHONE_STORE="$signing/key/release.p12" BRONTES_PHONE_PASSWORD_FILE="$signing/key/password" \
    ./gradlew -q assembleRelease
install -m 0644 build/outputs/apk/release/brontes-phone-release.apk "$output"
echo "$output"
