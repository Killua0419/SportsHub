import com.sportshub.app.ProxyService;

/** 桌面端冒烟：直接把 Android 里的本地代理跑在 PC 上，用于核对返回结构与 PC 版代理一致 */
public class ProxySmoke {
    public static void main(String[] args) throws Exception {
        int port = args.length > 0 ? Integer.parseInt(args[0]) : 8787;
        int minutes = args.length > 1 ? Integer.parseInt(args[1]) : 10;
        int p = new ProxyService().start(port);
        System.out.println("sportshub native proxy listening on " + p);
        Thread.sleep(minutes * 60L * 1000L);
        System.out.println("bye");
    }
}
