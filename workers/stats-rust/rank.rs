//! Stable descending rank of nonnegative counts. Only numeric counts and
//! insertion-order indices cross the Wasm boundary. No I/O or heap.
const CAPACITY: usize = 32_768;

// Distribute left to right each pass to preserve the original order of ties.
// The caller supplies the scratch slices to avoid allocating per request.
fn rank<'a>(counts: &[u32], mut order: &'a mut [u32], mut scratch: &'a mut [u32]) -> &'a [u32] {
    let mut max = 0;
    for (idx, (&count, item)) in counts.iter().zip(order.iter_mut()).enumerate() {
        *item = idx as u32;
        max = max.max(count);
    }

    let mut shift = 0;
    while max > 0 {
        let mut bucket = [0_usize; 256];
        let digit = |count: u32| ((count >> shift) & 255) as usize;
        for &count in counts {
            bucket[digit(count)] += 1;
        }
        let mut offset = 0;
        for b in bucket.iter_mut().rev() {
            let next = offset + *b;
            *b = offset;
            offset = next;
        }
        for &id in order.iter() {
            let at = &mut bucket[digit(counts[id as usize])];
            scratch[*at] = id;
            *at += 1;
        }
        std::mem::swap(&mut order, &mut scratch);
        shift += 8;
        max >>= 8;
    }
    order
}

#[cfg(target_arch = "wasm32")]
mod wasm {
    use super::{rank, CAPACITY};
    use std::cell::RefCell;

    struct Buffers {
        counts: [u32; CAPACITY],
        order: [u32; CAPACITY],
        scratch: [u32; CAPACITY],
    }
    thread_local! {
        static BUFFERS: RefCell<Buffers> = const { RefCell::new(Buffers {
            counts: [0; CAPACITY],
            order: [0; CAPACITY],
            scratch: [0; CAPACITY],
        }) };
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn capacity() -> usize {
        CAPACITY
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn counts_ptr() -> *mut u32 {
        BUFFERS.with_borrow_mut(|b| b.counts.as_mut_ptr())
    }

    // No allocation, callbacks or async work. Result valid until the next
    // rank call on this instance. Oversized requests are rejected.
    #[unsafe(no_mangle)]
    pub extern "C" fn rank_ptr(n: usize) -> *const u32 {
        if n > CAPACITY {
            return std::ptr::null();
        }
        BUFFERS.with_borrow_mut(|b| {
            rank(&b.counts[..n], &mut b.order[..n], &mut b.scratch[..n]).as_ptr()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn check(counts: &[u32]) {
        let mut a = vec![123; counts.len()];
        let mut b = vec![456; counts.len()];
        let mut expected = (0..counts.len() as u32).collect::<Vec<_>>();
        expected.sort_by_key(|&i| std::cmp::Reverse(counts[i as usize]));
        assert_eq!(rank(counts, &mut a, &mut b), expected);
    }
    #[test]
    fn ties_and_bytes() {
        check(&[]);
        check(&[0, 0, 0]);
        check(&[u32::MAX, 256, 255, 65_536, 0, 1 << 24, u32::MAX, 255]);
        check(&[2, 3, 2, 4, 3, 1, 1]);
    }
    #[test]
    fn stable_at_capacity() {
        let mut seed = 20261215_u32;
        for mask in [0xff, 0xffff, 0xffffff, u32::MAX] {
            let counts = (0..CAPACITY)
                .map(|_| {
                    seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                    (seed ^ (seed >> 13)) & mask
                })
                .collect::<Vec<_>>();
            check(&counts);
        }
    }
}
