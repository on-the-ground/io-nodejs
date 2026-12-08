Lobby setSlot("__io_call_failed", false)
Lobby setSlot("__io_call_failure", try(if(Lobby hasLocalSlot(Lobby __io_call_method) not, Exception raise("Unknown Lobby method: " .. Lobby __io_call_method))
	if((Lobby getSlot(Lobby __io_call_method) type != "Block") or(Lobby getSlot(Lobby __io_call_method) isActivatable not),
		Exception raise("Unknown Lobby method: " .. Lobby __io_call_method))
	Lobby setSlot("__io_call_result", Lobby perform(Lobby __io_call_method asSymbol, Lobby __io_call_args))
	Lobby setSlot("__io_call_result", if(Lobby getSlot("__io_call_result") isNil, "", Lobby getSlot("__io_call_result") asString))
	// Bytes the result takes on the JS bridge, so that JS can tell why a read failed.
	Lobby setSlot("__io_call_result_bytes",
		if(Lobby getSlot("__io_call_result") type == "Sequence", Lobby getSlot("__io_call_result") asUTF8 sizeInBytes, -1))
))
// The lines above keep the method where Io reported it in 1.1, so that backtraces match.
//
// A failure is kept in __io_call_error instead of failing the eval, so that the eval's
// output is only what the method printed. JS then prints the error with a second eval,
// so that it does not have to fit the JS bridge buffer. With __io_call_rethrow set,
// the failure fails the eval as in 1.1, the printed output and the error together.
if(Lobby getSlot("__io_call_failure") isNil not,
	if(Lobby getSlot("__io_call_rethrow") == true,
		Lobby __io_call_failure pass)
	Lobby __io_call_failure do(
		// The same text a failed eval prints: the error and its Io backtrace.
		m := nil
		try(m = coroutine backTraceString)
		if(m isNil or(m type != "Sequence") or(m isEmpty),
			if(try(m = "Exception: " .. error asString), m = "Exception: " .. type))
		Lobby setSlot("__io_call_error", m)
		Lobby setSlot("__io_call_failed", true)
	)
)
Lobby setSlot("__io_call_failure", nil)
nil
