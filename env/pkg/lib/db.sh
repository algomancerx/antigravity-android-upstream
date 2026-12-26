#!/data/data/com.agy/files/usr/bin/bash
# db.sh -- installed-package database. One .meta + one .files per package.

db_meta()  { printf '%s/%s.meta'  "$PKG_DB" "$1"; }
db_files() { printf '%s/%s.files' "$PKG_DB" "$1"; }

db_exists() { [ -f "$(db_meta "$1")" ]; }

db_get() {
    local f="$PKG_DB/$1.meta" key="$2" line
    [ -f "$f" ] || return 1
    while IFS= read -r line || [ -n "$line" ]; do
        case "$line" in
            "$key"=*) printf '%s\n' "${line#"$key"=}"; return 0 ;;
        esac
    done < "$f"
}

# db_put NAME VERSION ARCH < files-list
db_put() {
    ensure_dirs
    local name="$1" ver="$2" arch="$3" m f
    m="$(db_meta "$name")"; f="$(db_files "$name")"
    { printf 'name=%s\n' "$name"; printf 'version=%s\n' "$ver"; printf 'arch=%s\n' "$arch"; } > "$m.tmp"
    cat > "$f.tmp"
    mv "$m.tmp" "$m"; mv "$f.tmp" "$f"
}

db_remove() { rm -f "$(db_meta "$1")" "$(db_files "$1")"; }

db_list() {
    local metas=("$PKG_DB"/*.meta)
    [ -e "${metas[0]}" ] || return 0
    LC_ALL=C awk '
        BEGINFILE {
            base = FILENAME
            sub(/.*\//, "", base)
            sub(/\.meta$/, "", base)
            ver = ""
        }
        /^version=/ && ver == "" { ver = substr($0, 9) }
        ENDFILE { print base " " ver }
    ' "${metas[@]}"
}

db_owner() {
    [ "$#" -ge 1 ] || return 1
    grep -rlF -- "$1" "$PKG_DB"/*.files 2>/dev/null | while read -r f; do basename "$f" .files; done
}

db_sync_dpkg() {
    local status="${PREFIX}/var/lib/dpkg/status"
    [ -f "$status" ] || return 0
    ensure_dirs
    local stamp="$PKG_DB/.dpkg_stamp" sig="" saved=""
    sig="$(stat -c '%Y:%s' "$status" 2>/dev/null || true)"
    if [ -n "$sig" ] && [ -f "$stamp" ]; then
        IFS= read -r saved < "$stamp" || true
        [ "$saved" = "$sig" ] && return 0
    fi
    LC_ALL=C awk -v db="$PKG_DB" '
        function flush(    mf, ff, _line) {
            if (inst && pkg != "" && ver != "") {
                mf = db "/" pkg ".meta"
                if ((getline _line < mf) >= 0) {
                    close(mf)
                } else {
                    close(mf)
                    ff = db "/" pkg ".files"
                    printf "name=%s\nversion=%s\narch=%s\n", pkg, ver, (arch != "" ? arch : "aarch64") > mf
                    close(mf)
                    printf "" > ff
                    close(ff)
                }
            }
            pkg = ""; ver = ""; arch = ""; inst = 0
        }
        /^Package:/      { v = substr($0, 9);  gsub(/[ \r\t]/, "", v); pkg = v; next }
        /^Version:/      { v = substr($0, 9);  gsub(/[ \r\t]/, "", v); ver = v; next }
        /^Architecture:/ { v = substr($0, 14); gsub(/[ \r\t]/, "", v); arch = v; next }
        /^Status:.*installed[ \r\t]*$/ { inst = 1; next }
        /^$/ { flush(); next }
        END { flush() }
    ' "$status"
    [ -n "$sig" ] && printf '%s\n' "$sig" > "$stamp"
}
