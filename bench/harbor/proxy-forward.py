"""TCP forwarder so Docker containers can use a proxy that listens only on the host's loopback.

WSL (mirrored networking) shares Windows' 127.0.0.1, but containers cannot reach it; they can
reach the Docker bridge gateway (172.17.0.1). Run in WSL:
    python3 bench/harbor/proxy-forward.py [listen=172.17.0.1:7898] [target=127.0.0.1:7897]
and point Docker's client proxy config at http://172.17.0.1:7898.
It binds the gateway address only: under mirrored networking 0.0.0.0 would also open the
proxy to the local network.
"""

import asyncio
import sys

LISTEN_HOST, _, LISTEN_PORT = (sys.argv[1] if len(sys.argv) > 1 else "172.17.0.1:7898").partition(":")
TARGET_HOST, _, TARGET_PORT = (sys.argv[2] if len(sys.argv) > 2 else "127.0.0.1:7897").partition(":")


async def pipe(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    try:
        while data := await reader.read(65536):
            writer.write(data)
            await writer.drain()
    except (ConnectionError, asyncio.CancelledError):
        pass
    finally:
        writer.close()


async def handle(client_reader: asyncio.StreamReader, client_writer: asyncio.StreamWriter) -> None:
    try:
        upstream_reader, upstream_writer = await asyncio.open_connection(TARGET_HOST, int(TARGET_PORT))
    except OSError:
        client_writer.close()
        return
    await asyncio.gather(pipe(client_reader, upstream_writer), pipe(upstream_reader, client_writer))


async def main() -> None:
    server = await asyncio.start_server(handle, LISTEN_HOST, int(LISTEN_PORT))
    print(f"forwarding {LISTEN_HOST}:{LISTEN_PORT} -> {TARGET_HOST}:{TARGET_PORT}", flush=True)
    async with server:
        await server.serve_forever()


asyncio.run(main())
