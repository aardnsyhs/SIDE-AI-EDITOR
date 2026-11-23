import React from 'react';
import { Video } from 'lucide-react';

export default function MediaPlaceholder({ size = 120 }) {
  return (
    <div
      style={{ ...styles.box, width: size, height: Math.round(size * 0.56) }}
      aria-hidden="true"
    >
      <Video size={Math.round(size * 0.22)} color="#2a2a2a" />
    </div>
  );
}

const styles = {
  box: {
    background: '#161616',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 4,
    flexShrink: 0,
  },
};
