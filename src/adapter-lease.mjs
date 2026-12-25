/** Keep a retired adapter scope alive while calls still hold its prepared state. */
export function createAdapterLease(dispose, onDisposeError) {
  let references = 0;
  let retired = false;
  let closed = false;
  let closing;
  async function close() {
    if (!closing) {
      closed = true;
      closing = Promise.resolve().then(dispose);
      if (onDisposeError) closing = closing.catch(error => { onDisposeError(error); });
    }
    return closing;
  }
  return {
    get closed() { return closed; },
    get references() { return references; },
    retain() {
      if (closed) throw new Error('模型适配器已卸载');
      references += 1;
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        references -= 1;
        if (retired && references === 0) await close();
      };
    },
    async retire() {
      retired = true;
      if (references === 0) await close();
    },
    dispose: close
  };
}

// Keep the registry's held callback in a separate lexical scope. Otherwise it
// can retain the iterator's bound return/throw methods and prevent collection.
function streamRelease(held, finalizers, token) {
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    finalizers?.unregister(token);
    await held();
  };
}

/** Release completed streams, including early cancellation and thrown errors. */
export function leasedStream(createStream, lease, release, finalizers) {
  const held = release ?? lease.retain();
  const token = {};
  const finish = streamRelease(held, finalizers, token);
  // 不能再套一层 yield*：异步生成器会把 return/throw 排在未完成的 next 之后，
  // 导致内层无法及时收到取消信号。保持首次 next 时才创建上游流。
  let inner, closed = false;
  async function forward(method, value) {
    try {
      if (closed || (!inner && method !== 'next')) {
        closed = true;
        if (method === 'throw') throw value;
        return { done: true, value: method === 'return' ? value : undefined };
      }
      if (!inner) {
        if (lease.closed) throw new Error('模型适配器已卸载');
        inner = createStream()[Symbol.asyncIterator]();
      }
      const result = await inner[method](value);
      if (result.done) closed = true;
      return result;
    } catch (error) {
      closed = true;
      throw error;
    } finally {
      if (closed) await finish();
    }
  }
  const iterator = {
    [Symbol.asyncIterator]() { return this; },
    next: value => forward('next', value),
    return: value => forward('return', value),
    throw: error => forward('throw', error)
  };
  finalizers?.register(iterator, finish, token);
  return iterator;
}
