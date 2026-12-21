import { useEffect } from "react";
import "@rainbow-me/rainbowkit/styles.css";
import { ConnectButton, RainbowKitProvider, getDefaultConfig, lightTheme, useConnectModal } from "@rainbow-me/rainbowkit";
import { WagmiProvider, useAccount, useSwitchChain, useWalletClient } from "wagmi";
import { sepolia } from "wagmi/chains";
import { transport } from "./chain";
import type { Wallet } from "./chain";

// The whole wallet stack sits behind this one button, so it loads after the page and a visitor who
// only reads never waits for it. It reports the connected wallet up to the app through onChange.

const config = getDefaultConfig({
  appName: "ClearFund",
  appUrl: window.location.origin,
  appIcon: `${window.location.origin}/apple-touch-icon.png`,
  projectId: String(import.meta.env.VITE_WALLETCONNECT_PROJECT_ID || "clearfund"),
  chains: [sepolia],
  transports: { [sepolia.id]: transport },
  // Restores a saved connection after mounting instead of while rendering, which would update the
  // component that reports the wallet in the middle of another component's render.
  ssr: true,
});
const theme = lightTheme({ accentColor: "#3173ad", borderRadius: "large", fontStack: "system" });

export default function WalletButton({ onChange }: { onChange: (wallet: Wallet) => void }) {
  return (
    <WagmiProvider config={config}>
      <RainbowKitProvider initialChain={sepolia} theme={theme}>
        <Report onChange={onChange} />
        <ConnectButton showBalance={false} chainStatus="none" accountStatus="address" label="Connect wallet" />
      </RainbowKitProvider>
    </WagmiProvider>
  );
}

function Report({ onChange }: { onChange: (wallet: Wallet) => void }) {
  const { address, chainId, isConnected } = useAccount();
  const { openConnectModal } = useConnectModal();
  const { switchChain } = useSwitchChain();
  const { data: client } = useWalletClient();

  useEffect(() => {
    const account = isConnected && address ? address : null;
    onChange({
      account,
      // Right after switching accounts the client can still belong to the previous one.
      signer: client && client.account.address === account ? client : null,
      wrongNetwork: !!account && chainId !== sepolia.id,
      connect: () => openConnectModal?.(),
      switchToSepolia: () => switchChain({ chainId: sepolia.id }),
    });
  }, [address, chainId, isConnected, client, openConnectModal, switchChain, onChange]);
  return null;
}
