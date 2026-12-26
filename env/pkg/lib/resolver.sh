#!/data/data/com.agy/files/usr/bin/bash
# resolver.sh -- strict dependency closure and install-order resolution.
# Requires index_lookup, index_provider, db_exists and deb_vercmp.

# ver_satisfies VER OP WANT
ver_satisfies() {
    local c; c="$(deb_vercmp "$1" "$3")"
    case "$2" in
        ">=")     [ "$c" != "-1" ] ;;
        "<=")     [ "$c" != "1" ] ;;
        "="|"==") [ "$c" = "0" ] ;;
        ">>"|">") [ "$c" = "1" ] ;;
        "<<"|"<") [ "$c" = "-1" ] ;;
        *)        return 0 ;;
    esac
}

valid_package_name() {
    [[ "$1" =~ ^[A-Za-z0-9][A-Za-z0-9+._-]*$ ]]
}

# _choose_dep_into VARNAME TERM -> sets VARNAME to package line (no repo prefix)
_choose_dep_into() {
    local _outvar="$1" term="$2" out="" alt nm con op ver entry line lver tab=$'\t'
    local alts=()
    IFS='|' read -ra alts <<< "$term"
    for alt in "${alts[@]}"; do
        alt="${alt#"${alt%%[![:space:]]*}"}"
        alt="${alt%"${alt##*[![:space:]]}"}"
        [ -n "$alt" ] || continue
        nm="${alt%%(*}"
        nm="${nm%%[*}"
        nm="${nm%%:*}"
        nm="${nm%"${nm##*[![:space:]]}"}"
        [ -n "$nm" ] || continue
        con=""; op=""; ver=""
        if [[ "$alt" == *"("*")"* ]]; then
            con="${alt#*(}"
            con="${con%%)*}"
            read -r op ver _ <<< "$con"
        fi
        _index_lookup_into entry "$nm"
        if [ -z "$entry" ]; then
            _index_provider_into entry "$nm"
        fi
        [ -n "$entry" ] || continue
        line="${entry#*"$tab"}"
        if [ -n "$ver" ]; then
            IFS=$'\t' read -r _ lver _ <<< "$line"
            ver_satisfies "$lver" "$op" "$ver" || continue
        fi
        out="$line"; break
    done
    printf -v "$_outvar" '%s' "$out"
}

# choose_dep TERM -> package line (no repository prefix) or empty
choose_dep() {
    local _res
    _choose_dep_into _res "$1"
    [ -n "$_res" ] && printf '%s\n' "$_res"
}

# resolve NAME... -> complete install order, dependencies first. Fails closed
# for invalid names, unresolved dependencies, and cycles; no partial order leaks.
resolve() {
    local work="$PKG_ROOT/tmp/resolve.$$" name entry line provider rootname failed=0 tab=$'\t'
    rm -rf "$work"; mkdir -p "$work"
    for name in "$@"; do
        if ! valid_package_name "$name"; then
            warn "invalid package name: $name"
            failed=1; break
        fi
        db_exists "$name" && continue
        _index_lookup_into entry "$name"
        if [ -z "$entry" ]; then
            _index_provider_into provider "$name"
            if [ -z "$provider" ]; then
                warn "unknown package or provider: $name"
                failed=1; break
            fi
            line="${provider#*"$tab"}"
        else
            line="${entry#*"$tab"}"
        fi
        IFS=$'\t' read -r rootname _ <<< "$line"
        if ! r_visit "$rootname" "$work" "$line"; then
            failed=1; break
        fi
    done
    if [ "$failed" -eq 0 ] && [ -f "$work/order" ]; then
        cat "$work/order"
    fi
    rm -rf "$work"
    [ "$failed" -eq 0 ]
}

r_visit() {
    local name="$1" work="$2" line="${3:-}" entry dep pdep deps term cand cname tab=$'\t'
    local terms=()
    valid_package_name "$name" || { warn "invalid package name in index: $name"; return 1; }
    [ -f "$work/done/$name" ] && return 0
    db_exists "$name" && return 0
    [ -f "$work/doing/$name" ] && { warn "dependency cycle at: $name"; return 1; }
    if [ -z "$line" ]; then
        _index_lookup_into entry "$name"
        line="${entry#*"$tab"}"
    fi
    [ -n "$line" ] || { warn "unknown package in dependency closure: $name"; return 1; }
    mkdir -p "$work/done" "$work/doing"
    : > "$work/doing/$name"
    local _f=()
    IFS=$'\x1f' read -r -a _f <<< "${line//$'\t'/$'\x1f'}"
    dep="${_f[4]:-}"; pdep="${_f[5]:-}"
    deps="$dep,$pdep"
    IFS=',' read -ra terms <<< "$deps"
    for term in "${terms[@]}"; do
        term="${term#"${term%%[![:space:]]*}"}"
        term="${term%"${term##*[![:space:]]}"}"
        [ -n "$term" ] || continue
        _choose_dep_into cand "$term"
        if [ -z "$cand" ]; then
            warn "cannot resolve dependency: $term (for $name)"
            rm -f "$work/doing/$name"
            return 1
        fi
        IFS=$'\t' read -r cname _ <<< "$cand"
        if ! r_visit "$cname" "$work" "$cand"; then
            rm -f "$work/doing/$name"
            return 1
        fi
    done
    rm -f "$work/doing/$name"
    : > "$work/done/$name"
    printf '%s\n' "$name" >> "$work/order"
}
