#!/data/data/com.agy/files/usr/bin/bash
# index.sh -- Packages index helpers.
# Requires PKG_LIB, PKG_INDEX, deb_gt (version.sh).

declare -gA _PKG_IDX_CACHE=()
declare -gA _PKG_PROV_CACHE=()

# index_parse FILE -> TSV (see index.awk for columns)
index_parse() { LC_ALL=C awk -f "$PKG_LIB/index.awk" "$1"; }

# index_rebuild FILE.Packages -> writes FILE.tsv
index_rebuild() {
    [ -f "$1" ] || return 1
    _PKG_IDX_CACHE=()
    _PKG_PROV_CACHE=()
    LC_ALL=C awk -f "$PKG_LIB/index.awk" "$1" > "${1%.Packages}.tsv"
}

index_rebuild_all() {
    local f
    _PKG_IDX_CACHE=()
    _PKG_PROV_CACHE=()
    for f in "$PKG_INDEX"/repo.*.Packages; do
        [ -e "$f" ] || continue
        LC_ALL=C awk -f "$PKG_LIB/index.awk" "$f" > "${f%.Packages}.tsv"
    done
}

# index_ensure_tsvs -- rebuild only missing or stale repo.*.tsv files
index_ensure_tsvs() {
    local f tsv
    for f in "$PKG_INDEX"/repo.*.Packages; do
        [ -e "$f" ] || continue
        tsv="${f%.Packages}.tsv"
        if [ ! -f "$tsv" ] || [ "$f" -nt "$tsv" ]; then
            index_rebuild "$f"
        fi
    done
}

index_tsvs() {
    local f
    for f in "$PKG_INDEX"/repo.*.tsv; do
        [ -e "$f" ] && printf '%s\n' "$f"
    done
}

# _index_lookup_into VARNAME NAME -- sets VARNAME to "repo.N<TAB>line" (cached)
_index_lookup_into() {
    local _outvar="$1" name="$2" key="$PKG_INDEX:$2" res="" f tsvs=()
    if [[ -v _PKG_IDX_CACHE["$key"] ]]; then
        printf -v "$_outvar" '%s' "${_PKG_IDX_CACHE["$key"]}"
        return 0
    fi
    for f in "$PKG_INDEX"/repo.*.tsv; do
        [ -e "$f" ] && tsvs+=("$f")
    done
    if [ "${#tsvs[@]}" -gt 0 ]; then
        res="$(LC_ALL=C awk -F'\t' -v VERCMP_LIB=1 -v n="$name" \
            -f "$PKG_LIB/vercmp.awk" \
            -e '
                $1 == n {
                    if (bestver == "" || debcmp($2, bestver) == 1) {
                        bestver = $2
                        f = FILENAME
                        sub(/.*\//, "", f)
                        sub(/\.tsv$/, "", f)
                        best = f "\t" $0
                    }
                }
                END { if (best != "") print best }
            ' "${tsvs[@]}")"
    fi
    _PKG_IDX_CACHE["$key"]="$res"
    printf -v "$_outvar" '%s' "$res"
}

# index_lookup NAME -> "repo.N<TAB>line" of the highest version (all repos)
index_lookup() {
    local _res
    _index_lookup_into _res "$1"
    [ -n "$_res" ] && printf '%s\n' "$_res"
}

# _index_provider_into VARNAME NAME -- sets VARNAME to "repo.N<TAB>line" (cached)
_index_provider_into() {
    local _outvar="$1" name="$2" key="$PKG_INDEX:$2" res="" f tsvs=()
    if [[ -v _PKG_PROV_CACHE["$key"] ]]; then
        printf -v "$_outvar" '%s' "${_PKG_PROV_CACHE["$key"]}"
        return 0
    fi
    for f in "$PKG_INDEX"/repo.*.tsv; do
        [ -e "$f" ] && tsvs+=("$f")
    done
    if [ "${#tsvs[@]}" -gt 0 ]; then
        res="$(LC_ALL=C awk -F'\t' -v n="$name" '{
            c = split($7, a, ",")
            for (i = 1; i <= c; i++) {
                gsub(/ /, "", a[i])
                if (a[i] == n) {
                    f = FILENAME
                    sub(/.*\//, "", f)
                    sub(/\.tsv$/, "", f)
                    print f "\t" $0
                    exit
                }
            }
        }' "${tsvs[@]}")"
    fi
    _PKG_PROV_CACHE["$key"]="$res"
    printf -v "$_outvar" '%s' "$res"
}

# index_provider NAME -> "repo.N<TAB>line" of a package whose Provides has NAME
index_provider() {
    local _res
    _index_provider_into _res "$1"
    [ -n "$_res" ] && printf '%s\n' "$_res"
}

# E1 compat
index_get() { index_parse "$1" | awk -F'\t' -v n="$2" -v c="$3" '$1 == n { print $c }' | tail -n 1; }
index_best() { index_parse "$1" | awk -F'\t' -v n="$2" '$1 == n'; }
