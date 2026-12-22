// Command bridge exports rnnoise-go as a C shared library for Python ctypes.
//
// Build: go build -buildmode=c-shared -o librnnoise_go.so .
package main

/*
#include <stdint.h>
*/
import "C"

import (
	"sync"
	"unsafe"

	rnnoise "github.com/VoiceBlender/rnnoise-go"
	"github.com/VoiceBlender/rnnoise-go/model"
)

// Handles are small integers so no Go pointer ever crosses into C.
var (
	mu     sync.Mutex
	next   uintptr = 1
	states         = map[uintptr]*rnnoise.Denoiser{}
)

func get(h C.uintptr_t) *rnnoise.Denoiser {
	mu.Lock()
	defer mu.Unlock()
	return states[uintptr(h)]
}

// rnn_new returns a handle, or 0 if the rate or options are rejected.
// gain_floor_db must be <= 0 (0 = upstream behaviour). aggressiveness 0 or 1 =
// upstream behaviour.
//
//export rnn_new
func rnn_new(rate C.int, gainFloorDB C.double, aggressiveness C.double, fast C.int) C.uintptr_t {
	m, err := model.Load()
	if err != nil {
		return 0
	}
	d, err := rnnoise.New(rnnoise.Options{
		SampleRate:     int(rate),
		Model:          m,
		GainFloorDB:    float64(gainFloorDB),
		Aggressiveness: float64(aggressiveness),
		Fast:           fast != 0,
	})
	if err != nil {
		return 0
	}
	mu.Lock()
	defer mu.Unlock()
	h := next
	next++
	states[h] = d
	return C.uintptr_t(h)
}

// rnn_frame_size is samples per 10 ms frame, or -1 for a bad handle.
//
//export rnn_frame_size
func rnn_frame_size(h C.uintptr_t) C.int {
	d := get(h)
	if d == nil {
		return -1
	}
	return C.int(d.FrameSize())
}

// rnn_delay is the algorithmic delay in samples, or -1 for a bad handle.
//
//export rnn_delay
func rnn_delay(h C.uintptr_t) C.int {
	d := get(h)
	if d == nil {
		return -1
	}
	return C.int(d.Delay())
}

// rnn_process denoises nframes consecutive frames of int16 PCM in place.
// Returns the last frame's speech probability in thousandths, or -1 on error.
//
//export rnn_process
func rnn_process(h C.uintptr_t, buf *C.int16_t, nframes C.int) C.int {
	d := get(h)
	if d == nil || buf == nil || nframes < 0 {
		return -1
	}
	fs := d.FrameSize()
	s := unsafe.Slice((*int16)(unsafe.Pointer(buf)), fs*int(nframes))
	var vad float32
	for i := 0; i < int(nframes); i++ {
		f := s[i*fs : (i+1)*fs]
		v, err := d.ProcessInt16(f, f)
		if err != nil {
			return -1
		}
		vad = v
	}
	return C.int(vad * 1000)
}

//export rnn_reset
func rnn_reset(h C.uintptr_t) {
	if d := get(h); d != nil {
		d.Reset()
	}
}

//export rnn_free
func rnn_free(h C.uintptr_t) {
	mu.Lock()
	delete(states, uintptr(h))
	mu.Unlock()
}

func main() {}
