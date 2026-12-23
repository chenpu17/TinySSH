// Tauri 异步命令的执行顺序与提交顺序可以不同。每条终端通道最多发出一个请求，
// 首键不等定时器。仅合并在途期间相邻的普通字符，控制序列、回车及粘贴保持原边界。
type Batch = {
  keys: string;
  resolve: () => void;
  reject: (error: unknown) => void;
  done: Promise<void>;
};
type Lane = { pending: Batch[]; size: number; stopped: boolean };

export function orderedInput(failure: () => unknown) {
  const lanes = new Map<string, Map<number | undefined, Lane>>();

  function stop(lane: Lane, error: unknown) {
    lane.stopped = true;
    for (const batch of lane.pending.splice(0)) batch.reject(error);
    lane.size = 0;
  }

  function discard(sid: string, pane?: number) {
    const session = lanes.get(sid);
    if (!session) return;
    for (const [id, lane] of session) {
      if (pane === undefined || pane === id) {
        session.delete(id);
        stop(lane, failure());
      }
    }
    if (!session.size) lanes.delete(sid);
  }

  function send(sid: string, pane: number | undefined, keys: string, write: (keys: string) => Promise<void>) {
    let session = lanes.get(sid);
    if (!session) lanes.set(sid, session = new Map());
    const current = session.get(pane);
    if (current) {
      // 不缓存大段输入等待网络恢复。队列溢出时整批取消，避免仅把尾部的回车发出去。
      if (current.stopped || current.pending.length >= 256 || current.size + keys.length > 1024 * 1024) {
        const error = failure();
        stop(current, error);
        return Promise.reject(error);
      }
      current.size += keys.length;
      const tail = current.pending.at(-1);
      if (tail && keys.length <= 32 && tail.keys.length + keys.length <= 1024 &&
          !/[\x00-\x1f\x7f-\x9f]/.test(tail.keys + keys)) {
        tail.keys += keys;
        return tail.done;
      }
    }

    let resolve!: () => void, reject!: (error: unknown) => void;
    const done = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
    const batch = { keys, done, resolve, reject };
    if (current) {
      current.pending.push(batch);
      return done;
    }
    const lane: Lane = { pending: [], size: 0, stopped: false };
    session.set(pane, lane);
    const drain = async () => {
      let next: Batch | undefined = batch;
      try {
        while (next) {
          await write(next.keys);
          next.resolve();
          next = lane.pending.shift();
          if (next) lane.size -= next.keys.length;
        }
      } catch (error) {
        next?.reject(error);
        stop(lane, error);
      } finally {
        // 旧连接的 IPC 可能晚于新连接的第一笔输入完成。
        if (session.get(pane) === lane) session.delete(pane);
        if (!session.size && lanes.get(sid) === session) lanes.delete(sid);
      }
    };
    void drain();
    return done;
  }
  return { send, discard };
}
