FROM dstacktee/dstack-ingress:20250924@sha256:40429d78060ef3066b5f93676bf3ba7c2e9ac47d4648440febfdda558aed4b32 AS upstream-scripts

FROM nginx:1.30.9-trixie@sha256:2ece2c0e9b7e6585b9877609bb3d843d8fd336abc61a05b5b11661e313fdc442

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        openssl \
        bash \
        python3 \
        python3-pip \
        python3-pkg-resources \
        python3-requests \
        python3-venv \
        curl \
        jq \
        coreutils \
    && rm -rf /var/lib/apt/lists/* /var/log/* /var/cache/ldconfig/aux-cache

RUN mkdir -p \
        /etc/letsencrypt \
        /var/www/certbot \
        /usr/share/nginx/html \
        /etc/nginx/conf.d \
        /var/log/nginx \
    && ln -sf /dev/stdout /var/log/nginx/access.log \
    && ln -sf /dev/stderr /var/log/nginx/error.log

# Load the request log format and destination in the http context.
COPY access-log.conf /etc/nginx/conf.d/00-access-log.conf
RUN set -e; \
    conf=/etc/nginx/nginx.conf; \
    test "$(grep -cE '^[[:space:]]*access_log[[:space:]]' "$conf")" = 1; \
    sed -i \
        -e '/^[[:space:]]*access_log[[:space:]]/d' \
        -e '/^[[:space:]]*log_format[[:space:]]\+main[[:space:]]/,/;[[:space:]]*$/d' \
        "$conf"; \
    if grep -Eq 'access_log|log_format[[:space:]]+main([[:space:];]|$)' "$conf" \
        || [ "$(grep -E '(^|[[:space:];{}])error_log[[:space:]]' "$conf")" != 'error_log  /var/log/nginx/error.log notice;' ] \
        || ! grep -Fxq '    include /etc/nginx/conf.d/*.conf;' "$conf"; then \
        echo "ingress: unexpected $conf after configuring request logs" >&2; \
        exit 1; \
    fi

COPY --from=upstream-scripts /scripts /scripts
COPY --from=upstream-scripts /etc/.GIT_REV /etc/.GIT_REV

ENV PATH=/scripts:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
ENV PYTHONPATH=/scripts
ENV PYTHONUNBUFFERED=1

RUN mv /scripts/entrypoint.sh /scripts/entrypoint-original.sh

# The upstream entrypoint generates the nginx server block with
# `ssl_ecdh_curve secp384r1;`. Configure TLS 1.3 X25519MLKEM768 ahead of
# X25519, P-256, and P-384 so compatible clients negotiate X25519MLKEM768 on
# initial handshake while keeping classical fallback (TC-2518). The checks fail
# the build if the upstream script changes this line.
RUN test "$(grep -cF 'ssl_ecdh_curve secp384r1;' /scripts/entrypoint-original.sh)" = 1 \
    && sed -i 's#ssl_ecdh_curve secp384r1;#ssl_ecdh_curve X25519MLKEM768:X25519:prime256v1:secp384r1;#' /scripts/entrypoint-original.sh \
    && test "$(grep -cF 'ssl_ecdh_curve X25519MLKEM768:X25519:prime256v1:secp384r1;' /scripts/entrypoint-original.sh)" = 1 \
    && ! grep -qF 'ssl_ecdh_curve secp384r1;' /scripts/entrypoint-original.sh

COPY entrypoint.sh /scripts/entrypoint.sh
RUN chmod +x /scripts/*.sh /scripts/*.py /scripts/entrypoint.sh /scripts/entrypoint-original.sh

# Fail-closed build assertions: OpenSSL 3.5+ with X25519MLKEM768, nginx
# built/linked against OpenSSL 3.5+, and valid Python syntax/imports.
RUN set -eux; \
    openssl version | grep -qE '^OpenSSL (3\.([5-9]|[1-9][0-9]+)|[4-9]\.)'; \
    openssl list -tls-groups -tls1_3 | grep -qE '(^|[:[:space:]])X25519MLKEM768([:[:space:]]|$)'; \
    nginx_v="$(nginx -V 2>&1)"; \
    printf '%s\n' "$nginx_v" | grep -qE 'built with OpenSSL (3\.([5-9]|[1-9][0-9]+)|[4-9]\.)'; \
    if printf '%s\n' "$nginx_v" | grep -q 'running with OpenSSL '; then \
        printf '%s\n' "$nginx_v" | grep -qE 'running with OpenSSL (3\.([5-9]|[1-9][0-9]+)|[4-9]\.)'; \
    fi; \
    python3 -m py_compile /scripts/*.py /scripts/dns_providers/*.py; \
    python3 -c 'import sys; sys.path.insert(0, "/scripts"); import certman, dnsman, dns_providers'

ENTRYPOINT ["/scripts/entrypoint.sh"]
CMD ["nginx", "-g", "daemon off;"]
