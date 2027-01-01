/* The pictures of a video call: the other person's filling the screen, turned upright, and our camera's in the corner. */

import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';

function Picture(props: { stream: MediaStream; class: string; rotation?: number }) {
  const ref = useRef<HTMLVideoElement>(null);
  const [box, setBox] = useState<{ w: number; h: number } | null>(null);
  const sideways = !!props.rotation && props.rotation % 180 !== 0;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.srcObject = props.stream;
    el.play().catch(() => {
      // plays when the first frame arrives
    });
    return () => {
      el.srcObject = null;
    };
  }, [props.stream]);
  useLayoutEffect(() => {
    const parent = ref.current && ref.current.parentElement;
    if (parent) setBox({ w: parent.clientWidth, h: parent.clientHeight });
  }, [props.rotation]);
  const style = props.rotation && box ? { width: (sideways ? box.h : box.w) + 'px', height: (sideways ? box.w : box.h) + 'px', transform: `translate(-50%, -50%) rotate(${props.rotation}deg)` } : undefined;
  return <video ref={ref} class={props.class} style={style} muted playsInline />;
}

export function CallPictures(props: { remote: MediaStream | null; local: MediaStream | null; rotation: number }) {
  return (
    <>
      {props.remote && <Picture stream={props.remote} class="call-remote" rotation={props.rotation} />}
      {props.local && <Picture stream={props.local} class={props.remote ? 'call-local' : 'call-remote'} />}
    </>
  );
}
