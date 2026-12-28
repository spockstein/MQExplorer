import * as net from 'net';

/** A TCP proxy whose connections can be cut, like a cable that is pulled. */
export async function startProxy(targetPort: number) {
    const sockets = new Set<net.Socket>();
    let cut = false;
    const server = net.createServer(client => {
        if (cut) {
            client.destroy();
            return;
        }
        const upstream = net.connect(targetPort, 'localhost');
        for (const [one, other] of [[client, upstream], [upstream, client]]) {
            sockets.add(one);
            one.on('error', () => undefined);
            one.on('close', () => { sockets.delete(one); other.destroy(); });
            one.pipe(other);
        }
    });
    await new Promise<void>(resolve => server.listen(0, 'localhost', resolve));
    return {
        port: (server.address() as net.AddressInfo).port,
        cut() { cut = true; sockets.forEach(socket => socket.destroy()); },
        close() { this.cut(); server.close(); }
    };
}
