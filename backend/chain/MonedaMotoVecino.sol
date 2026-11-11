// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Moneda MotoVecino (MVC), nov-2026.
// Es una moneda de PREMIOS, no dinero:
//  - Solo MotoVecino (el "minter") crea monedas, cuando la gente termina viajes.
//  - NO se pueden pasar de una persona a otra: no hay transfer ni approve.
//    Así nadie las vende, las roba ni las cambia por pesos.
//  - Al canjear un premio, MotoVecino las quema (burn).
// Las monedas se anotan en "lotes" (uno al día). Cada lote tiene un id único:
// si el servidor reintenta el mismo lote, el contrato lo rechaza y nunca se
// pagan dos veces.
contract MonedaMotoVecino {
    string public constant name = "Moneda MotoVecino";
    string public constant symbol = "MVC";
    uint8 public constant decimals = 0;

    uint256 public totalSupply;
    address public owner;
    address public minter;

    mapping(address => uint256) public balanceOf;
    mapping(bytes32 => bool) public loteHecho;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Lote(bytes32 indexed loteId, uint256 personas, uint256 total);
    event Canje(address indexed persona, uint256 monedas, bytes32 indexed ref);
    event MinterCambiado(address minter);
    event OwnerCambiado(address owner);

    modifier soloOwner() { require(msg.sender == owner, "solo owner"); _; }
    modifier soloMinter() { require(msg.sender == minter, "solo minter"); _; }

    constructor(address minter_) {
        owner = msg.sender;
        minter = minter_;
        emit OwnerCambiado(msg.sender);
        emit MinterCambiado(minter_);
    }

    function anotarLote(bytes32 loteId, address[] calldata personas, uint256[] calldata monedas) external soloMinter {
        require(!loteHecho[loteId], "lote ya anotado");
        require(personas.length == monedas.length && personas.length > 0, "lote vacio o disparejo");
        loteHecho[loteId] = true;
        uint256 total;
        for (uint256 i = 0; i < personas.length; i++) {
            require(personas[i] != address(0) && monedas[i] > 0, "dato malo");
            balanceOf[personas[i]] += monedas[i];
            total += monedas[i];
            emit Transfer(address(0), personas[i], monedas[i]);
        }
        totalSupply += total;
        emit Lote(loteId, personas.length, total);
    }

    // Canjes del día en un solo envío (mismo cuidado de lote: nunca dos veces).
    function quemarLote(bytes32 loteId, address[] calldata personas, uint256[] calldata monedas) external soloMinter {
        require(!loteHecho[loteId], "lote ya anotado");
        require(personas.length == monedas.length && personas.length > 0, "lote vacio o disparejo");
        loteHecho[loteId] = true;
        uint256 total;
        for (uint256 i = 0; i < personas.length; i++) {
            require(balanceOf[personas[i]] >= monedas[i] && monedas[i] > 0, "saldo insuficiente");
            balanceOf[personas[i]] -= monedas[i];
            total += monedas[i];
            emit Transfer(personas[i], address(0), monedas[i]);
            emit Canje(personas[i], monedas[i], loteId);
        }
        totalSupply -= total;
        emit Lote(loteId, personas.length, total);
    }

    function quemar(address persona, uint256 monedas, bytes32 ref) external soloMinter {
        require(balanceOf[persona] >= monedas && monedas > 0, "saldo insuficiente");
        balanceOf[persona] -= monedas;
        totalSupply -= monedas;
        emit Transfer(persona, address(0), monedas);
        emit Canje(persona, monedas, ref);
    }

    function cambiarMinter(address nuevo) external soloOwner {
        require(nuevo != address(0), "direccion vacia");
        minter = nuevo;
        emit MinterCambiado(nuevo);
    }

    function cambiarOwner(address nuevo) external soloOwner {
        require(nuevo != address(0), "direccion vacia");
        owner = nuevo;
        emit OwnerCambiado(nuevo);
    }
}
