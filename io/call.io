// A failure is kept in __io_call_error instead of failing the eval, so that the eval's
// output is only what the method printed. Same text as a failed eval: the error and its
// Io backtrace, cut to fit the JS bridge buffer.
Lobby setSlot("__io_call_error", nil)
Lobby setSlot("__io_call_failure", try(
	if(Lobby hasLocalSlot(Lobby __io_call_method) not, Exception raise("Unknown Lobby method: " .. Lobby __io_call_method))
	if((Lobby getSlot(Lobby __io_call_method) type != "Block") or(Lobby getSlot(Lobby __io_call_method) isActivatable not),
		Exception raise("Unknown Lobby method: " .. Lobby __io_call_method))
	Lobby setSlot("__io_call_result", Lobby perform(Lobby __io_call_method asSymbol, Lobby __io_call_args))
	Lobby setSlot("__io_call_result", if(Lobby getSlot("__io_call_result") isNil, "", Lobby getSlot("__io_call_result") asString))
	// Bytes the result takes on the JS bridge, so that JS can tell why a read failed.
	Lobby setSlot("__io_call_result_bytes",
		if(Lobby getSlot("__io_call_result") type == "Sequence", Lobby getSlot("__io_call_result") asUTF8 sizeInBytes, -1))
))
if(Lobby getSlot("__io_call_failure") isNil not,
	Lobby __io_call_failure do(
		m := nil
		try(m = coroutine backTraceString)
		if(m isNil or(m type != "Sequence") or(m isEmpty),
			if(try(m = "Exception: " .. error asString), m = "Exception: " .. type))
		// 16000 characters stay under the 64 KiB buffer in any encoding.
		if(m size > 16000, m = m exSlice(0, 16000) .. "\n... (Io error truncated)")
		Lobby setSlot("__io_call_error", m)
	)
)
Lobby removeSlot("__io_call_failure")
nil
