
if(Lobby hasLocalSlot(Lobby __io_call_method) not, Exception raise("Unknown Lobby method: " .. Lobby __io_call_method))
if((Lobby getSlot(Lobby __io_call_method) type != "Block") or(Lobby getSlot(Lobby __io_call_method) isActivatable not),
	Exception raise("Unknown Lobby method: " .. Lobby __io_call_method))
Lobby setSlot("__io_call_result", Lobby perform(Lobby __io_call_method asSymbol, Lobby __io_call_args))
Lobby setSlot("__io_call_result", if(Lobby getSlot("__io_call_result") isNil, "", Lobby getSlot("__io_call_result") asString))
// Bytes the result takes on the JS bridge, so that JS can tell why a read failed.
Lobby setSlot("__io_call_result_bytes",
	if(Lobby getSlot("__io_call_result") type == "Sequence", Lobby getSlot("__io_call_result") asUTF8 sizeInBytes, -1))
nil
